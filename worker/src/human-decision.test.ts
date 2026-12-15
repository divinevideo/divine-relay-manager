// ABOUTME: Tests for human decision persistence in moderation handlers
// ABOUTME: Verifies markHumanReviewed is called from action paths and reopen preserves moderation_targets

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import worker from './index';
import { markHumanReviewed } from './human-decision';
import { __clearModeratorLoginCache } from './moderator-identity';

// Test nsec (same throwaway key as nip86.test.ts)
const TEST_NSEC = 'nsec1vl029mgpspedva04g90vltkh6fvh240zqtv9k0t9af8935ke9laqsnlfe5';

// Mock WebSocket that auto-accepts published events
class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  readyState = MockWebSocket.OPEN;
  private listeners: Map<string, Array<(event: unknown) => void>> = new Map();

  constructor(_url: string) {
    // Auto-fire open
    setTimeout(() => this.emit('open', {}), 0);
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type)!.push(listener);
  }

  send(data: string): void {
    const parsed = JSON.parse(data);
    if (parsed[0] === 'EVENT') {
      // Auto-respond OK to EVENT publishes
      setTimeout(() => {
        this.emit('message', { data: JSON.stringify(['OK', parsed[1]?.id || 'test', true, '']) });
      }, 0);
    } else if (parsed[0] === 'REQ') {
      // Auto-respond EOSE (no results) to REQ subscriptions
      const subId = parsed[1];
      setTimeout(() => {
        this.emit('message', { data: JSON.stringify(['EOSE', subId]) });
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

// Track all SQL statements executed against the mock DB
function createMockDB() {
  const sqlLog: { sql: string; bindings: unknown[] }[] = [];
  // The SQL of every statement a batch ran, so a test can tell a batch that
  // executed from statements that were only prepared.
  const executed: string[] = [];

  const db = {
    prepare: vi.fn().mockImplementation((sql: string) => {
      const stmt = {
        sql,
        bind: vi.fn().mockImplementation((...args: unknown[]) => {
          sqlLog.push({ sql, bindings: args });
          return {
            sql,
            run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 1 } }),
            first: vi.fn().mockResolvedValue(null),
            all: vi.fn().mockResolvedValue({ results: [] }),
          };
        }),
        run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 0 } }),
        first: vi.fn().mockResolvedValue(null),
        all: vi.fn().mockResolvedValue({ results: [] }),
      };
      return stmt;
    }),
    // Each statement is already logged at bind; a batch records and runs them.
    batch: vi.fn().mockImplementation(async (stmts: Array<{ sql: string; run: () => Promise<unknown> }>) => {
      executed.push(...stmts.map(stmt => stmt.sql));
      return Promise.all(stmts.map(stmt => stmt.run()));
    }),
  };

  return { db, sqlLog, executed };
}

const TEST_ADMIN_KEY = 'test-admin-key';

function createEnv(db: unknown, operations: unknown[] = []) {
  return {
    NOSTR_NSEC: TEST_NSEC,
    RELAY_URL: 'wss://relay.test.com',
    ALLOWED_ORIGINS: 'http://localhost:5173',
    ADMIN_API_KEY: TEST_ADMIN_KEY,
    DB: db,
    REPORT_WATCHER: {
      idFromName: () => 'singleton',
      get: () => ({
        fetch: async (request: Request) => {
          const operation = await request.json() as { eventId: string; relayAction: string };
          operations.push(operation);
          const recorded = operation.relayAction === 'review'
            ? await markHumanReviewed(db as D1Database, 'event', operation.eventId)
            : true;
          return Response.json({ success: true, recorded });
        },
      }),
    },
  };
}

describe('human decision persistence', () => {
  let mockFetch: ReturnType<typeof vi.fn>;
  let mockCtx: ExecutionContext;

  beforeEach(() => {
    mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ result: true }),
    });
    vi.stubGlobal('fetch', mockFetch);
    vi.stubGlobal('WebSocket', MockWebSocket);
    mockCtx = { waitUntil: vi.fn(), passThroughOnException: vi.fn() } as unknown as ExecutionContext;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('POST /api/decisions (handleLogDecision)', () => {
    it('should call markHumanReviewed when logging a generic decision', async () => {
      const { db, sqlLog } = createMockDB();
      const env = createEnv(db);

      const request = new Request('http://localhost/api/decisions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Key': TEST_ADMIN_KEY },
        body: JSON.stringify({
          targetType: 'event',
          targetId: 'event_abc123',
          action: 'reviewed',
          reason: 'Reviewed by moderator',
        }),
      });

      const response = await worker.fetch(request, env as never, mockCtx);
      expect(response.status).toBe(200);

      // Should have an INSERT into moderation_targets
      const targetInserts = sqlLog.filter(s => s.sql.includes('moderation_targets'));
      expect(targetInserts.length).toBeGreaterThan(0);

      const upsert = targetInserts.find(s => s.sql.includes('INSERT INTO moderation_targets'));
      expect(upsert).toBeDefined();
      expect(upsert!.bindings).toContain('event_abc123');
      expect(upsert!.bindings).toContain('event');
      expect(upsert!.sql).not.toContain('last_human_action');
    });

    it.each([
      'auto_hidden',
      'auto_hide_reversed',
      'auto_hide_restored',
      'auto_hide_confirmed',
    ])('rejects coordinated event state action %s', async (action) => {
      const { db, sqlLog } = createMockDB();
      const env = createEnv(db);

      const response = await worker.fetch(new Request('http://localhost/api/decisions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Key': TEST_ADMIN_KEY },
        body: JSON.stringify({ targetType: 'event', targetId: 'event_abc123', action }),
      }), env as never, mockCtx);

      expect(response.status).toBe(400);
      expect(sqlLog.some(({ sql }) => sql.includes('INSERT INTO moderation_decisions'))).toBe(false);
    });

    // The repo's scripts post decisions without one.
    it('records a decision sent with no moderatorPubkey as NULL', async () => {
      const { db, sqlLog } = createMockDB();
      const env = createEnv(db);

      const response = await worker.fetch(new Request('http://localhost/api/decisions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Key': TEST_ADMIN_KEY },
        body: JSON.stringify({ targetType: 'event', targetId: 'c'.repeat(64), action: 'dismiss', reason: 'Test: dismiss' }),
      }), env as never, mockCtx);

      expect(response.status).toBe(200);
      const insert = sqlLog.find(({ sql }) => sql.includes('INSERT INTO moderation_decisions'));
      expect(insert?.bindings).toEqual(['event', 'c'.repeat(64), 'dismiss', 'Test: dismiss', null, null]);
    });

    it('should mark human reviewed for all moderator action types', async () => {
      const actions = [
        'reviewed',
        'restore_event',
        'ban_user',
        'delete_event',
        'block_media',
      ];

      for (const action of actions) {
        const { db, sqlLog } = createMockDB();
        const env = createEnv(db);

        const request = new Request('http://localhost/api/decisions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Admin-Key': TEST_ADMIN_KEY },
          body: JSON.stringify({
            targetType: 'event',
            targetId: `target_${action}`,
            action,
            reason: `Test ${action}`,
          }),
        });

        const response = await worker.fetch(request, env as never, mockCtx);
        expect(response.status).toBe(200);

        const targetInserts = sqlLog.filter(s => s.sql.includes('moderation_targets'));
        expect(targetInserts.length).toBeGreaterThan(0);
      }
    });
  });

  describe('DELETE /api/decisions/:targetId (handleReopenTarget)', () => {
    // Reopen (#324) records a `reopened` row and deletes nothing.
    it('should record a reopen, delete no decisions, and NOT touch moderation_targets', async () => {
      const { db, sqlLog } = createMockDB();
      const env = createEnv(db);

      const request = new Request('http://localhost/api/decisions/event_abc123?targetType=event', {
        method: 'DELETE',
        headers: { 'X-Admin-Key': TEST_ADMIN_KEY },
      });

      const response = await worker.fetch(request, env as never, mockCtx);
      const body = await response.json() as { success: boolean };
      expect(body.success).toBe(true);

      const reopens = sqlLog.filter(s => s.sql.includes('INSERT INTO moderation_decisions'));
      expect(reopens.length).toBe(1);
      expect(reopens[0].bindings).toEqual(['event', 'event_abc123', 'reopened', 'Reopened', null]); // admin key: no verified moderator
      expect(sqlLog.filter(s => s.sql.includes('DELETE FROM moderation_decisions'))).toHaveLength(0);

      // Should NOT have any DELETE/UPDATE on moderation_targets
      const targetDeletes = sqlLog.filter(s =>
        s.sql.includes('moderation_targets') &&
        (s.sql.includes('DELETE') || s.sql.includes('UPDATE'))
      );
      expect(targetDeletes.length).toBe(0);
    });
  });

  describe('POST /api/publish (handlePublish, kind 1985 resolution labels)', () => {
    it('should call markHumanReviewed for resolution labels', async () => {
      const { db, sqlLog } = createMockDB();
      const env = createEnv(db);

      // Mock publishToRelay to succeed
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ['OK', 'event_id', true, ''],
        text: async () => JSON.stringify(['OK', 'event_id', true, '']),
      });

      const request = new Request('http://localhost/api/publish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Key': TEST_ADMIN_KEY },
        body: JSON.stringify({
          kind: 1985,
          content: 'Reviewed',
          tags: [
            ['L', 'moderation/resolution'],
            ['l', 'reviewed', 'moderation/resolution'],
            ['e', 'target_event_xyz'],
          ],
        }),
      });

      const response = await worker.fetch(request, env as never, mockCtx);
      expect(response.status).toBe(200);

      // Should have an INSERT into moderation_targets for the target event
      const targetInserts = sqlLog.filter(s => s.sql.includes('moderation_targets'));
      expect(targetInserts.length).toBeGreaterThan(0);

      const upsert = targetInserts.find(s => s.sql.includes('INSERT INTO moderation_targets'));
      expect(upsert).toBeDefined();
      expect(upsert!.bindings).toContain('target_event_xyz');
    });

    // An older frontend can send a report's tag as written (#313, #315). The
    // label is signed with the lowercase id, and the human-review mark keys it
    // that way, as every reader does.
    it('names a resolution label\'s target in lowercase, in the label and the mark', async () => {
      const { db, sqlLog } = createMockDB();
      const env = createEnv(db);
      const pubkey = 'cd'.repeat(32);
      const sent: string[] = [];
      const originalSend = MockWebSocket.prototype.send;
      vi.spyOn(MockWebSocket.prototype, 'send').mockImplementation(function (this: MockWebSocket, data: string) {
        sent.push(data);
        originalSend.call(this, data);
      });

      const response = await worker.fetch(new Request('http://localhost/api/publish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Key': TEST_ADMIN_KEY },
        body: JSON.stringify({
          kind: 1985,
          content: 'Reviewed',
          tags: [
            ['L', 'moderation/resolution'],
            ['l', 'reviewed', 'moderation/resolution'],
            ['p', pubkey.toUpperCase()],
          ],
        }),
      }), env as never, mockCtx);

      expect(response.status).toBe(200);
      const published = sent.map(d => JSON.parse(d)).find(m => m[0] === 'EVENT')?.[1] as { tags: string[][] };
      expect(published.tags).toContainEqual(['p', pubkey]);
      const upsert = sqlLog.find(s => s.sql.includes('INSERT INTO moderation_targets'));
      expect(upsert!.bindings).toContain(pubkey);
      expect(upsert!.bindings).not.toContain(pubkey.toUpperCase());
    });

    describe('recording the label in D1', () => {
      const resolutionBody = {
        kind: 1985,
        content: 'Reviewed',
        tags: [
          ['L', 'moderation/resolution'],
          ['l', 'reviewed', 'moderation/resolution'],
          ['e', 'target_event_xyz'],
        ],
      };
      // createEnv sets neither label switch: every decertify below runs with both
      // off, since a certificate must not outlive a sync-off period that missed
      // a label (the copy may be read again as soon as sync is back on).
      const publish = (env: unknown) => worker.fetch(new Request('http://localhost/api/publish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Key': TEST_ADMIN_KEY },
        body: JSON.stringify(resolutionBody),
      }), env as never, mockCtx);
      const labelInserts = (log: { sql: string; bindings: unknown[] }[]) => log.filter(s => s.sql.includes('INSERT INTO resolution_labels'));

      it('records the label after the relay accepts it', async () => {
        const { db, sqlLog } = createMockDB();
        const response = await publish(createEnv(db));
        expect(response.status).toBe(200);
        const inserts = labelInserts(sqlLog);
        expect(inserts).toHaveLength(1);
        // [label_id, created_at, signer, target_event, target_pubkey, status, event_json, source, recorded_at]
        expect(inserts[0].bindings[3]).toBe('target_event_xyz');
        expect(inserts[0].bindings[5]).toBe('reviewed');
        expect(inserts[0].bindings[7]).toBe('publish');
        const stored = JSON.parse(inserts[0].bindings[6] as string);
        expect(stored.id).toBe(inserts[0].bindings[0]);
        expect(stored.sig).toMatch(/^[0-9a-f]{128}$/);
      });

      it('records nothing when the relay rejects it', async () => {
        const { db, sqlLog } = createMockDB();
        class RejectingWebSocket extends MockWebSocket {
          send(data: string): void {
            const parsed = JSON.parse(data);
            if (parsed[0] === 'EVENT') {
              (this as unknown as { emit: (t: string, e: unknown) => void })
                .emit('message', { data: JSON.stringify(['OK', parsed[1]?.id, false, 'blocked: no']) });
            } else super.send(data);
          }
        }
        vi.stubGlobal('WebSocket', RejectingWebSocket);
        const response = await publish(createEnv(db));
        expect(response.status).toBe(500);
        expect(labelInserts(sqlLog)).toHaveLength(0);
      });

      // A relay that answers "not OK", times out or closes the socket may still
      // have stored the label. The copy may then lack a label the relay holds,
      // so it is decertified. The publish answer is unchanged.
      describe('when the relay publish fails', () => {
        class RejectingWebSocket extends MockWebSocket {
          send(data: string): void {
            const parsed = JSON.parse(data);
            if (parsed[0] === 'EVENT') {
              (this as unknown as { emit: (t: string, e: unknown) => void })
                .emit('message', { data: JSON.stringify(['OK', parsed[1]?.id, false, 'blocked: no']) });
            } else super.send(data);
          }
        }
        const isDecertify = (sql: string) => /DELETE FROM report_index_meta/.test(sql) && sql.includes('labels_certified_at');
        const publishWith = async (
          db: ReturnType<typeof createMockDB>['db'],
          body: unknown = resolutionBody,
          socket: typeof MockWebSocket = RejectingWebSocket,
        ) => {
          vi.stubGlobal('WebSocket', socket);
          return worker.fetch(new Request('http://localhost/api/publish', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Admin-Key': TEST_ADMIN_KEY },
            body: JSON.stringify(body),
          }), createEnv(db) as never, mockCtx);
        };

        it('decertifies the copy for a resolution label, and answers as before', async () => {
          const { db, executed } = createMockDB();
          const response = await publishWith(db);
          expect(response.status).toBe(500);
          expect(await response.json()).toEqual({ success: false, error: 'blocked: no', recorded: true, reconciled: true });
          // The decertify batch ran: the certificate's delete and the doubt stamp.
          expect(executed.filter(isDecertify)).toHaveLength(1);
          expect(executed.filter(sql => sql.includes("'labels_doubt_at'"))).toHaveLength(1);
        });

        // Only an OK naming the event sent counts. An OK for another event is
        // ignored, so with no answer for this one the publish times out: a
        // failed publish (no copy write), which decertifies the copy.
        it('ignores an OK for another event, timing out with no copy write', async () => {
          class OtherOkWebSocket extends MockWebSocket {
            send(data: string): void {
              const parsed = JSON.parse(data);
              if (parsed[0] === 'EVENT') {
                (this as unknown as { emit: (t: string, e: unknown) => void })
                  .emit('message', { data: JSON.stringify(['OK', 'f'.repeat(64), true, '']) });
              } else super.send(data);
            }
          }
          const { db, sqlLog, executed } = createMockDB();
          vi.useFakeTimers();
          try {
            const pending = publishWith(db, resolutionBody, OtherOkWebSocket);
            await vi.advanceTimersByTimeAsync(10_000);
            const response = await pending;
            expect(response.status).toBe(500);
            expect(await response.json()).toMatchObject({ success: false, error: 'Timeout connecting to relay' });
          } finally {
            vi.useRealTimers();
          }
          expect(labelInserts(sqlLog)).toHaveLength(0);
          expect(executed.filter(isDecertify)).toHaveLength(1);
        });

        it('still accepts the OK for its own event after one for another', async () => {
          class OtherThenOwnOkWebSocket extends MockWebSocket {
            send(data: string): void {
              const parsed = JSON.parse(data);
              if (parsed[0] === 'EVENT') {
                const emit = (this as unknown as { emit: (t: string, e: unknown) => void }).emit.bind(this);
                emit('message', { data: JSON.stringify(['OK', 'f'.repeat(64), false, 'not yours']) });
                emit('message', { data: JSON.stringify(['OK', parsed[1].id, true, '']) });
              } else super.send(data);
            }
          }
          const { db, sqlLog } = createMockDB();
          const response = await publishWith(db, resolutionBody, OtherThenOwnOkWebSocket);
          expect(response.status).toBe(200);
          expect(labelInserts(sqlLog)).toHaveLength(1);
        });

        it.each([
          ['missing acceptance flag', []],
          ['non-boolean acceptance flag', ['true']],
          ['non-string message', [false, 42]],
        ])('waits for a valid reply after an OK with a %s', async (_name, malformedFields) => {
          class MalformedThenValidOkWebSocket extends MockWebSocket {
            send(data: string): void {
              const parsed = JSON.parse(data);
              if (parsed[0] === 'EVENT') {
                const emit = (this as unknown as { emit: (t: string, e: unknown) => void }).emit.bind(this);
                emit('message', { data: JSON.stringify(['OK', parsed[1].id, ...malformedFields]) });
                emit('message', { data: JSON.stringify(['OK', parsed[1].id, true]) });
              } else super.send(data);
            }
          }
          const { db, sqlLog, executed } = createMockDB();
          const response = await publishWith(db, resolutionBody, MalformedThenValidOkWebSocket);
          expect(response.status).toBe(200);
          expect(labelInserts(sqlLog)).toHaveLength(1);
          expect(executed.filter(isDecertify)).toHaveLength(0);
        });

        // NIP-01: an OK is an array. An object with the same positions is not
        // one, so it is ignored like any other frame and the publish times out:
        // a failed publish, with no copy write.
        it('ignores an OK-shaped object that is not an array, timing out with no copy write', async () => {
          class ObjectOkWebSocket extends MockWebSocket {
            send(data: string): void {
              const parsed = JSON.parse(data);
              if (parsed[0] === 'EVENT') {
                (this as unknown as { emit: (t: string, e: unknown) => void })
                  .emit('message', { data: JSON.stringify({ 0: 'OK', 1: parsed[1].id, 2: true, 3: '' }) });
              } else super.send(data);
            }
          }
          const { db, sqlLog, executed } = createMockDB();
          vi.useFakeTimers();
          try {
            const pending = publishWith(db, resolutionBody, ObjectOkWebSocket);
            await vi.advanceTimersByTimeAsync(10_000);
            const response = await pending;
            expect(response.status).toBe(500);
            expect(await response.json()).toMatchObject({ success: false, error: 'Timeout connecting to relay' });
          } finally {
            vi.useRealTimers();
          }
          expect(labelInserts(sqlLog)).toHaveLength(0);
          expect(executed.filter(isDecertify)).toHaveLength(1);
        });

        // Closing the socket is cleanup. A close that throws after the relay's
        // OK must not leave the publish unanswered (its timeout is already
        // cleared): the OK still decides the result.
        it('still answers after an OK when closing the socket throws', async () => {
          class ThrowingCloseWebSocket extends MockWebSocket {
            close(): void { throw new Error('close failed'); }
          }
          for (const [socket, status] of [
            [ThrowingCloseWebSocket, 200],
            [class extends ThrowingCloseWebSocket {
              send(data: string): void {
                const parsed = JSON.parse(data);
                if (parsed[0] === 'EVENT') {
                  (this as unknown as { emit: (t: string, e: unknown) => void })
                    .emit('message', { data: JSON.stringify(['OK', parsed[1].id, false, 'blocked: no']) });
                } else super.send(data);
              }
            }, 500],
          ] as const) {
            const { db, sqlLog } = createMockDB();
            const answered = await Promise.race([
              publishWith(db, resolutionBody, socket).then(r => r.status),
              new Promise(resolve => setTimeout(() => resolve('no answer'), 200)),
            ]);
            expect(answered).toBe(status);
            expect(labelInserts(sqlLog)).toHaveLength(status === 200 ? 1 : 0);
          }
        });

        it('answers exactly the same when the decertify itself fails', async () => {
          const { db } = createMockDB();
          const realPrepare = db.prepare.getMockImplementation()!;
          db.prepare.mockImplementation((sql: string) => {
            if (isDecertify(sql)) throw new Error('decertify detail');
            return realPrepare(sql);
          });
          const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
          const response = await publishWith(db);
          expect(response.status).toBe(500);
          expect(await response.json()).toEqual({ success: false, error: 'blocked: no', recorded: true, reconciled: true });
          const logged = errors.mock.calls.flat().map(a => (a instanceof Error ? `${a.name} ${a.message}` : String(a))).join(' ');
          expect(logged).toContain('decertify failed');
          expect(logged).not.toContain('decertify detail');
        });

        it('leaves the copy alone for a label outside moderation/resolution', async () => {
          const { db, executed } = createMockDB();
          const response = await publishWith(db, {
            kind: 1985, content: '', tags: [['L', 'moderation/other'], ['l', 'x', 'moderation/other'], ['e', 'target_event_xyz']],
          });
          expect(response.status).toBe(500);
          expect(executed.filter(isDecertify)).toHaveLength(0);
        });
      });

      it('still answers success when the label write throws', async () => {
        const { db, sqlLog } = createMockDB();
        const realPrepare = db.prepare.getMockImplementation()!;
        db.prepare.mockImplementation((sql: string) => {
          if (sql.includes('INSERT INTO resolution_labels')) throw new Error('d1 down');
          return realPrepare(sql);
        });
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        const response = await publish(createEnv(db));
        const body = await response.json() as { success: boolean };
        expect(response.status).toBe(200);
        expect(body.success).toBe(true);
        expect(errors.mock.calls.some(c => String(c[0]).includes('resolution label'))).toBe(true);
        expect(labelInserts(sqlLog)).toHaveLength(0);
      });

      it('marks the copy uncertified when the label write throws', async () => {
        const { db, sqlLog, executed } = createMockDB();
        const realPrepare = db.prepare.getMockImplementation()!;
        vi.spyOn(console, 'error').mockImplementation(() => {});
        db.prepare.mockImplementation((sql: string) => {
          if (sql.includes('INSERT INTO resolution_labels')) throw new Error('d1 down');
          return realPrepare(sql);
        });
        const response = await publish(createEnv(db));
        expect(response.status).toBe(200);
        expect(executed.filter(sql => /DELETE FROM report_index_meta/.test(sql) && sql.includes('labels_certified_at')))
          .toHaveLength(1);
        expect(labelInserts(sqlLog)).toHaveLength(0);
      });

      // Once the relay holds the label, the copy must record it or be
      // decertified, even if the moderator's browser gives up first: the work
      // from the relay call on is registered with waitUntil, and still awaited.
      it('keeps the copy write alive past a client disconnect, and answers after it', async () => {
        const { db, sqlLog } = createMockDB();
        const realPrepare = db.prepare.getMockImplementation()!;
        let releaseWrite!: () => void;
        const writeHeld = new Promise<void>(resolve => { releaseWrite = resolve; });
        let writeReached!: () => void;
        const reachedWrite = new Promise<void>(resolve => { writeReached = resolve; });
        db.prepare.mockImplementation((sql: string) => {
          const stmt = realPrepare(sql);
          if (!sql.includes('INSERT INTO resolution_labels')) return stmt;
          return {
            ...stmt,
            bind: (...args: unknown[]) => ({
              ...stmt.bind(...args),
              run: async () => {
                writeReached();
                await writeHeld;
                return { success: true, meta: { changes: 1 } };
              },
            }),
          };
        });
        const waitUntil = vi.fn();
        const pending = worker.fetch(new Request('http://localhost/api/publish', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Admin-Key': TEST_ADMIN_KEY },
          body: JSON.stringify(resolutionBody),
        }), createEnv(db) as never, { waitUntil, passThroughOnException: vi.fn() } as unknown as ExecutionContext);

        let responded = false;
        void pending.then(() => { responded = true; });
        await reachedWrite;
        expect(waitUntil).toHaveBeenCalled();
        const registered = Promise.all(waitUntil.mock.calls.map(c => c[0]));
        const settledWithWriteHeld = await Promise.race([
          registered.then(() => true),
          new Promise(resolve => setTimeout(() => resolve(false), 20)),
        ]);
        expect(settledWithWriteHeld).toBe(false);
        // The answer waits for the copy write too: it is not sent first and the
        // write left to waitUntil alone.
        expect(responded).toBe(false);
        releaseWrite();
        expect((await pending).status).toBe(200);
        await registered;
        expect(labelInserts(sqlLog)).toHaveLength(1);
      });

      // Registered before the relay send starts, so no part of the send runs
      // unprotected.
      it('registers the publish with waitUntil before the relay send starts', async () => {
        const waitUntil = vi.fn();
        let registeredAtSend = -1;
        class RecordingWebSocket extends MockWebSocket {
          send(data: string): void {
            if (JSON.parse(data)[0] === 'EVENT') registeredAtSend = waitUntil.mock.calls.length;
            super.send(data);
          }
        }
        vi.stubGlobal('WebSocket', RecordingWebSocket);
        const { db } = createMockDB();
        const response = await worker.fetch(new Request('http://localhost/api/publish', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Admin-Key': TEST_ADMIN_KEY },
          body: JSON.stringify(resolutionBody),
        }), createEnv(db) as never, { waitUntil, passThroughOnException: vi.fn() } as unknown as ExecutionContext);
        expect(response.status).toBe(200);
        expect(registeredAtSend).toBe(1);
      });

      // Everything after the relay send is kept alive with it: the human-review
      // mark and the Zendesk sync too, so a disconnect cannot leave the label
      // published and its bookkeeping (an open ticket) undone.
      it('keeps the human-review mark and the Zendesk sync alive past a client disconnect', async () => {
        const { db, sqlLog } = createMockDB();
        const realPrepare = db.prepare.getMockImplementation()!;
        let releaseLookup!: () => void;
        const lookupHeld = new Promise<void>(resolve => { releaseLookup = resolve; });
        let lookupReached!: () => void;
        const reachedLookup = new Promise<void>(resolve => { lookupReached = resolve; });
        let lookupDone = false;
        db.prepare.mockImplementation((sql: string) => {
          const stmt = realPrepare(sql);
          if (!/SELECT ticket_id FROM zendesk_tickets/.test(sql)) return stmt;
          return {
            ...stmt,
            bind: (...args: unknown[]) => ({
              ...stmt.bind(...args),
              all: async () => {
                lookupReached();
                await lookupHeld;
                lookupDone = true;
                return { results: [], success: true, meta: {} };
              },
            }),
          };
        });
        const waitUntil = vi.fn();
        const pending = worker.fetch(new Request('http://localhost/api/publish', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Admin-Key': TEST_ADMIN_KEY },
          body: JSON.stringify({ ...resolutionBody, tags: [
            ['L', 'moderation/resolution'], ['l', 'reviewed', 'moderation/resolution'], ['p', 'cd'.repeat(32)],
          ] }),
        }), createEnv(db) as never, { waitUntil, passThroughOnException: vi.fn() } as unknown as ExecutionContext);

        await reachedLookup;
        // The account's human-review mark ran after the publish, inside the same protected work.
        expect(sqlLog.some(st => st.sql.includes('INSERT INTO moderation_targets'))).toBe(true);
        const registered = Promise.all(waitUntil.mock.calls.map(c => c[0]));
        const settledWithLookupHeld = await Promise.race([
          registered.then(() => true),
          new Promise(resolve => setTimeout(() => resolve(false), 20)),
        ]);
        expect(settledWithLookupHeld).toBe(false);
        releaseLookup();
        expect((await pending).status).toBe(200);
        await registered;
        expect(lookupDone).toBe(true);
      });

      it('still answers success when the label write and the decertify both throw, logging the error name only', async () => {
        const { db } = createMockDB();
        const realPrepare = db.prepare.getMockImplementation()!;
        db.prepare.mockImplementation((sql: string) => {
          if (sql.includes('INSERT INTO resolution_labels')) throw new Error('copy write detail');
          if (/DELETE FROM report_index_meta/.test(sql)) throw new Error('decertify detail');
          return realPrepare(sql);
        });
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        const response = await publish(createEnv(db));
        const body = await response.json() as { success: boolean };
        expect(response.status).toBe(200);
        expect(body.success).toBe(true);
        const lines = errors.mock.calls.map(c => c.map(a => (a instanceof Error ? `${a.name} ${a.message}` : String(a))).join(' '));
        const decertifyLines = lines.filter(l => l.includes('decertify'));
        expect(decertifyLines).toHaveLength(1);
        expect(decertifyLines[0]).not.toContain('decertify detail');
        const writeLines = lines.filter(l => l.includes('Failed to record resolution label'));
        expect(writeLines).toHaveLength(1);
        expect(writeLines[0]).not.toContain('copy write detail');
      });
    });

    // A body that is not a JSON object answers 400 before any work: no D1, no
    // relay socket, no signing.
    it('answers 400 to a publish body that is not a JSON object', async () => {
      const opened = vi.fn();
      vi.stubGlobal('WebSocket', class extends MockWebSocket {
        constructor(url: string) { super(url); opened(); }
      });
      for (const raw of ['null', '[1985]', '5', '"text"', 'true', '{not json']) {
        const { db, sqlLog } = createMockDB();
        const response = await worker.fetch(new Request('http://localhost/api/publish', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Admin-Key': TEST_ADMIN_KEY },
          body: raw,
        }), createEnv(db) as never, mockCtx);
        expect(response.status, raw).toBe(400);
        expect(await response.json(), raw).toEqual({ success: false, error: 'Request body must be a JSON object' });
        expect(sqlLog, raw).toEqual([]);
      }
      expect(opened).not.toHaveBeenCalled();
    });

    // What those checks still let through is published as sent: an expiration
    // on a label outside the resolution namespace, and an integer created_at.
    it('publishes an expiring label outside the resolution namespace, and an integer created_at', async () => {
      const sent: string[] = [];
      const originalSend = MockWebSocket.prototype.send;
      vi.spyOn(MockWebSocket.prototype, 'send').mockImplementation(function (this: MockWebSocket, data: string) {
        sent.push(data);
        originalSend.call(this, data);
      });
      const label = [['L', 'moderation/resolution'], ['l', 'reviewed', 'moderation/resolution']];
      for (const body of [
        { kind: 1985, content: '', tags: [['L', 'other/namespace'], ['l', 'x', 'other/namespace'], ['expiration', '1900000000']] },
        { kind: 1985, content: '', tags: [...label, ['e', 'ab'.repeat(32)]], created_at: 1800000000 },
      ]) {
        sent.length = 0;
        const { db } = createMockDB();
        const response = await worker.fetch(new Request('http://localhost/api/publish', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Admin-Key': TEST_ADMIN_KEY },
          body: JSON.stringify(body),
        }), createEnv(db) as never, mockCtx);
        const name = JSON.stringify(body);
        expect(response.status, name).toBe(200);
        const published = sent.map(d => JSON.parse(d)).find(m => m[0] === 'EVENT')?.[1] as { tags: string[][]; created_at: number };
        expect(published.tags, name).toEqual(body.tags);
        if ('created_at' in body) expect(published.created_at, name).toBe(body.created_at);
      }
    });

    // A JSON object whose fields have the wrong shape answers 400 too, before
    // any work: tags must be an array of non-empty string arrays (when sent at
    // all), content a string, and created_at (when sent) an integer. A
    // resolution label may not expire (NIP-40): the relay would stop returning
    // it while the copy kept counting it; and its e and p tags must carry a
    // value. The kind checks are unchanged.
    it('answers 400 to a publish body whose tags, content or created_at have the wrong shape, or a resolution label that expires or has a valueless e or p tag', async () => {
      const opened = vi.fn();
      vi.stubGlobal('WebSocket', class extends MockWebSocket {
        constructor(url: string) { super(url); opened(); }
      });
      const label = [['L', 'moderation/resolution'], ['l', 'reviewed', 'moderation/resolution']];
      for (const [body, error] of [
        [{ kind: 1985, content: '', tags: {} }, 'tags must be an array of non-empty string arrays'],
        [{ kind: 1985, content: '', tags: null }, 'tags must be an array of non-empty string arrays'],
        [{ kind: 1985, content: '', tags: [...label, ['e', 42]] }, 'tags must be an array of non-empty string arrays'],
        [{ kind: 1985, content: '', tags: [...label, 'e'] }, 'tags must be an array of non-empty string arrays'],
        [{ kind: 1985, content: '', tags: [...label, []] }, 'tags must be an array of non-empty string arrays'],
        [{ kind: 1985, content: 5, tags: label }, 'content must be a string'],
        [{ kind: 1985, content: '', tags: label, created_at: '1800000000' }, 'created_at must be an integer'],
        [{ kind: 1985, content: '', tags: label, created_at: 1800000000.5 }, 'created_at must be an integer'],
        [{ kind: 1985, content: '', tags: label, created_at: null }, 'created_at must be an integer'],
        [{ kind: 1985, content: '', tags: [...label, ['expiration', '1900000000']] }, 'a resolution label cannot carry an expiration tag'],
        // The review's repro: follow-up would take the target type from the
        // valueless e and the id from the p, and record the wrong target.
        [{ kind: 1985, content: '', tags: [...label, ['e'], ['p', 'cd'.repeat(32)]] }, "a resolution label's e and p tags must each carry a value"],
        [{ kind: 1985, content: '', tags: [...label, ['p']] }, "a resolution label's e and p tags must each carry a value"],
        [{ kind: 1985, content: '', tags: [...label, ['e', ''], ['p', 'cd'.repeat(32)]] }, "a resolution label's e and p tags must each carry a value"],
      ] as const) {
        const { db, sqlLog } = createMockDB();
        const response = await worker.fetch(new Request('http://localhost/api/publish', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Admin-Key': TEST_ADMIN_KEY },
          body: JSON.stringify(body),
        }), createEnv(db) as never, mockCtx);
        const name = JSON.stringify(body);
        expect(response.status, name).toBe(400);
        expect(await response.json(), name).toEqual({ success: false, error });
        expect(sqlLog, name).toEqual([]);
      }
      expect(opened).not.toHaveBeenCalled();
    });

    it('should NOT call markHumanReviewed for non-resolution labels', async () => {
      const { db, sqlLog } = createMockDB();
      const env = createEnv(db);

      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ['OK', 'event_id', true, ''],
        text: async () => JSON.stringify(['OK', 'event_id', true, '']),
      });

      const request = new Request('http://localhost/api/publish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Key': TEST_ADMIN_KEY },
        body: JSON.stringify({
          kind: 1985,
          content: 'Some label',
          tags: [
            ['L', 'some/other/namespace'],
            ['l', 'some-label', 'some/other/namespace'],
            ['e', 'target_event_xyz'],
          ],
        }),
      });

      const response = await worker.fetch(request, env as never, mockCtx);
      expect(response.status).toBe(200);

      // Should NOT have an INSERT into moderation_targets
      const targetInserts = sqlLog.filter(s =>
        s.sql.includes('moderation_targets') && s.sql.includes('INSERT')
      );
      expect(targetInserts.length).toBe(0);
    });

    it('persists the admission fence before publishing an event resolution label', async () => {
      const { db, sqlLog } = createMockDB();
      const env = createEnv(db);
      let reviewedAtPublication = false;
      const originalSend = MockWebSocket.prototype.send;
      vi.spyOn(MockWebSocket.prototype, 'send').mockImplementation(function (this: MockWebSocket, data: string) {
        if (JSON.parse(data)[0] === 'EVENT') {
          reviewedAtPublication = sqlLog.some(entry => entry.sql.includes('INSERT INTO moderation_targets'));
        }
        originalSend.call(this, data);
      });
      const response = await worker.fetch(new Request('http://localhost/api/publish', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Admin-Key': TEST_ADMIN_KEY },
        body: JSON.stringify({ kind: 1985, content: 'Reviewed', tags: [
          ['L', 'moderation/resolution'], ['l', 'reviewed', 'moderation/resolution'], ['e', 'cd'.repeat(32)],
        ] }),
      }), env as never, mockCtx);
      expect(response.status).toBe(200);
      expect(reviewedAtPublication).toBe(true);
    });

    // The event coordinator refuses an id that is not lowercase, so an older
    // tab marking an uppercase-tagged event report reviewed needs the label's
    // e value lowercased before it reaches the coordinator.
    it('hands the coordinator and the relay an event label\'s target in lowercase', async () => {
      const { db } = createMockDB();
      const operations: Array<{ eventId: string }> = [];
      const env = createEnv(db, operations);
      const id = 'cd'.repeat(32);
      const sent: string[] = [];
      const originalSend = MockWebSocket.prototype.send;
      vi.spyOn(MockWebSocket.prototype, 'send').mockImplementation(function (this: MockWebSocket, data: string) {
        sent.push(data);
        originalSend.call(this, data);
      });
      const response = await worker.fetch(new Request('http://localhost/api/publish', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Admin-Key': TEST_ADMIN_KEY },
        body: JSON.stringify({ kind: 1985, content: 'Reviewed', tags: [
          ['L', 'moderation/resolution'], ['l', 'reviewed', 'moderation/resolution'], ['e', id.toUpperCase()],
        ] }),
      }), env as never, mockCtx);
      expect(response.status).toBe(200);
      expect(operations.map(o => o.eventId)).toEqual([id]);
      const published = sent.map(d => JSON.parse(d)).find(m => m[0] === 'EVENT')?.[1] as { tags: string[][] };
      expect(published.tags).toContainEqual(['e', id]);
    });

    it('reports saved human review when the later label publication fails', async () => {
      const { db, sqlLog } = createMockDB();
      vi.stubGlobal('WebSocket', class { constructor() { throw new Error('Synthetic relay unavailable'); } });
      const response = await worker.fetch(new Request('http://localhost/api/publish', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Admin-Key': TEST_ADMIN_KEY },
        body: JSON.stringify({ kind: 1985, content: 'Reviewed', tags: [
          ['L', 'moderation/resolution'], ['l', 'reviewed', 'moderation/resolution'], ['e', 'cd'.repeat(32)],
        ] }),
      }), createEnv(db) as never, mockCtx);
      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({ success: false, recorded: true, reconciled: true });
      expect(sqlLog.some(entry => entry.sql.includes('INSERT INTO moderation_targets'))).toBe(true);
      expect(sqlLog.some(entry => entry.sql.includes('zendesk_tickets'))).toBe(false);
    });

    it('serializes a dismissal mark without allowing the event or replacing hide direction', async () => {
      const { db, sqlLog } = createMockDB();
      const operations: unknown[] = [];
      const env = createEnv(db, operations);
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ['OK', 'event_id', true, ''],
        text: async () => JSON.stringify(['OK', 'event_id', true, '']),
      });
      const eventId = 'ab'.repeat(32);

      const response = await worker.fetch(new Request('http://localhost/api/publish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Key': TEST_ADMIN_KEY },
        body: JSON.stringify({
          kind: 1985,
          content: 'Dismissed',
          tags: [
            ['L', 'moderation/resolution'],
            ['l', 'dismissed', 'moderation/resolution'],
            ['e', eventId],
          ],
          moderationReason: 'False positive report',
        }),
      }), env as never, mockCtx);

      expect(response.status).toBe(200);
      expect(operations).toEqual([{
        eventId,
        relayAction: 'review',
        humanAction: 'dismissed',
        reason: 'False positive report',
      }]);
      expect(await response.json()).toMatchObject({ success: true, recorded: true, reconciled: true });
      const upsert = sqlLog.find(entry => entry.sql.includes('INSERT INTO moderation_targets'));
      expect(upsert).toBeDefined();
      expect(upsert?.sql).not.toContain('last_human_action');
    });

    it('reports unresolved dismissal state when D1 is not configured', async () => {
      const { db } = createMockDB();
      const env = { ...createEnv(db), DB: undefined };
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ['OK', 'event_id', true, ''],
        text: async () => JSON.stringify(['OK', 'event_id', true, '']),
      });

      const response = await worker.fetch(new Request('http://localhost/api/publish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Key': TEST_ADMIN_KEY },
        body: JSON.stringify({
          kind: 1985,
          content: 'Dismissed',
          tags: [
            ['L', 'moderation/resolution'],
            ['l', 'dismissed', 'moderation/resolution'],
            ['e', 'ab'.repeat(32)],
          ],
        }),
      }), env as never, mockCtx);

      expect(response.status).toBe(502);
      const body = await response.json() as Record<string, unknown>;
      expect(body).toMatchObject({
        success: false,
        recorded: false,
        reconciled: false,
        error: 'Moderation database is not configured',
      });
      expect(body).not.toHaveProperty('event');
    });

    it('reports reconciliation false when restore succeeds but the human mark fails', async () => {
      const { db } = createMockDB();
      const env = createEnv(db);
      env.REPORT_WATCHER.get = () => ({
        fetch: async () => Response.json({ success: true, recorded: false }),
      });
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ['OK', 'event_id', true, ''],
        text: async () => JSON.stringify(['OK', 'event_id', true, '']),
      });

      const response = await worker.fetch(new Request('http://localhost/api/publish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Key': TEST_ADMIN_KEY },
        body: JSON.stringify({
          kind: 1985,
          content: 'Dismissed',
          tags: [
            ['L', 'moderation/resolution'],
            ['l', 'dismissed', 'moderation/resolution'],
            ['e', 'cd'.repeat(32)],
          ],
        }),
      }), env as never, mockCtx);

      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({
        success: false,
        recorded: false,
        reconciled: false,
        error: 'Human-review state was not recorded',
      });
    });

    it('routes Reports reviewed through the case guard before recording human review', async () => {
      const { db, sqlLog } = createMockDB();
      const env = createEnv(db);
      env.REPORT_WATCHER.get = () => ({
        fetch: async () => Response.json({ success: false, conflict: true, error: 'Review the current revision' }),
      });
      const response = await worker.fetch(new Request('http://localhost/api/publish', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Admin-Key': TEST_ADMIN_KEY },
        body: JSON.stringify({ kind: 1985, content: 'Reviewed', tags: [
          ['L', 'moderation/resolution'], ['l', 'reviewed', 'moderation/resolution'], ['e', 'cd'.repeat(32)],
        ] }),
      }), env as never, mockCtx);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ success: false, reconciled: false });
      expect(sqlLog.some(entry => entry.sql.includes('INSERT INTO moderation_targets'))).toBe(false);
      expect(sqlLog.some(entry => entry.sql.includes('zendesk_tickets'))).toBe(false);
    });

    it.each(['dismissed', 'no-action', 'false-positive'])('does not publish or close tickets when a case refuses %s', async status => {
      const { db, sqlLog } = createMockDB();
      const env = createEnv(db);
      const published = vi.spyOn(MockWebSocket.prototype, 'send');
      env.REPORT_WATCHER.get = () => ({
        fetch: async () => Response.json({ success: false, conflict: true, error: 'Review the current revision' }),
      });
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ['OK', 'event_id', true, ''],
        text: async () => JSON.stringify(['OK', 'event_id', true, '']),
      });

      const response = await worker.fetch(new Request('http://localhost/api/publish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Key': TEST_ADMIN_KEY },
        body: JSON.stringify({
          kind: 1985,
          content: 'Dismissed',
          tags: [
            ['L', 'moderation/resolution'],
            ['l', status, 'moderation/resolution'],
            ['e', 'cd'.repeat(32)],
          ],
        }),
      }), env as never, mockCtx);

      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ success: false, recorded: false, reconciled: false });
      expect(sqlLog.some(entry => entry.sql.includes('zendesk_tickets'))).toBe(false);
      expect(published).not.toHaveBeenCalled();
    });

    it('returns explicit recording status for a pubkey dismissal', async () => {
      const { db } = createMockDB();
      const env = createEnv(db);
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ['OK', 'event_id', true, ''],
        text: async () => JSON.stringify(['OK', 'event_id', true, '']),
      });

      const response = await worker.fetch(new Request('http://localhost/api/publish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Key': TEST_ADMIN_KEY },
        body: JSON.stringify({
          kind: 1985,
          content: 'Dismissed',
          tags: [
            ['L', 'moderation/resolution'],
            ['l', 'dismissed', 'moderation/resolution'],
            ['p', 'ef'.repeat(32)],
          ],
        }),
      }), env as never, mockCtx);

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ success: true, recorded: true, reconciled: true });
    });
  });

  describe('DM notification failure isolation', () => {
    it('banpubkey via relay-rpc succeeds when notify fails', async () => {
      const { db } = createMockDB();
      const env = createEnv(db);
      // No MODERATION_ADMIN_URL -- notifyModerationService will throw

      const request = new Request('http://localhost/api/relay-rpc', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Key': TEST_ADMIN_KEY },
        body: JSON.stringify({
          method: 'banpubkey',
          params: ['abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234', 'spam'],
        }),
      });

      const response = await worker.fetch(request, env as never, mockCtx);
      expect(response.status).toBe(200);
      const body = await response.json() as { success: boolean };
      expect(body.success).toBe(true);

      // waitUntil should have been called with the DM promise
      expect(mockCtx.waitUntil).toHaveBeenCalled();
    });

    it('ban_pubkey via moderate succeeds when notify fails', async () => {
      const { db } = createMockDB();
      const env = createEnv(db);
      // No MODERATION_ADMIN_URL -- notifyModerationService will throw

      const request = new Request('http://localhost/api/moderate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Key': TEST_ADMIN_KEY },
        body: JSON.stringify({
          action: 'ban_pubkey',
          pubkey: 'abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234',
          reason: 'spam',
        }),
      });

      const response = await worker.fetch(request, env as never, mockCtx);
      expect(response.status).toBe(200);
      const body = await response.json() as { success: boolean };
      expect(body.success).toBe(true);

      expect(mockCtx.waitUntil).toHaveBeenCalled();
    });

    // The unban goes to the relay as written, so a ban stored in uppercase stays
    // removable; the human-review mark keys the lowercase id every reader uses.
    it('allow_pubkey unbans the spelling given and marks the lowercase id', async () => {
      const { db, sqlLog } = createMockDB();
      const env = createEnv(db);
      const pubkey = 'ef'.repeat(32);
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ result: true }),
        text: async () => JSON.stringify({ result: true }),
      });

      const response = await worker.fetch(new Request('http://localhost/api/moderate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Key': TEST_ADMIN_KEY },
        body: JSON.stringify({ action: 'allow_pubkey', pubkey: pubkey.toUpperCase() }),
      }), env as never, mockCtx);

      expect(response.status).toBe(200);
      const rpcBodies = mockFetch.mock.calls
        .map(c => (c[1] as { body?: unknown } | undefined)?.body)
        .filter((b): b is string => typeof b === 'string' && b.includes('unbanpubkey'));
      expect(rpcBodies.some(b => b.includes(pubkey.toUpperCase()))).toBe(true);
      const upsert = sqlLog.find(s => s.sql.includes('INSERT INTO moderation_targets'));
      expect(upsert!.bindings).toContain(pubkey);
      expect(upsert!.bindings).not.toContain(pubkey.toUpperCase());
    });

    it('delete_event via moderate succeeds when notify fails', async () => {
      const { db } = createMockDB();
      const env = createEnv(db);
      // No MODERATION_ADMIN_URL -- notifyModerationService will throw

      const request = new Request('http://localhost/api/moderate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Key': TEST_ADMIN_KEY },
        body: JSON.stringify({
          action: 'delete_event',
          eventId: 'ab'.repeat(32),
          pubkey: 'abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234',
          reason: 'Content violation',
        }),
      });

      const response = await worker.fetch(request, env as never, mockCtx);
      expect(response.status).toBe(200);
      const body = await response.json() as { success: boolean };
      expect(body.success).toBe(true);

      expect(mockCtx.waitUntil).toHaveBeenCalled();
    });
  });

  // #178 phase 2: the recorded moderator is the verified Divine login, never a
  // body field. Each route is driven three ways: a verified login, no login
  // (the route's existing fallback), and a body claim with no login (ignored).
  describe('moderator attribution comes from the verified login', () => {
    const VERIFIED = 'b'.repeat(64);
    const FORGED = 'c'.repeat(64);
    const EVENT_ID = 'ab'.repeat(32);
    const resolutionTags = [
      ['L', 'moderation/resolution'],
      ['l', 'reviewed', 'moderation/resolution'],
      ['e', EVENT_ID],
    ];

    type Route = {
      name: string;
      path: string;
      body: Record<string, unknown>;
      // What the route recorded as the moderator: undefined when it recorded none.
      recorded: (ctx: { operations: Array<Record<string, unknown>>; sqlLog: { sql: string; bindings: unknown[] }[] }) => unknown;
      fallback: unknown;
      // Defaults to the verified pubkey; routes with two sinks give a pair.
      verified?: unknown;
    };
    // A missing op must not read as "op without a moderator": return a sentinel
    // so a route that skips the DO call cannot pass the fallback cases.
    const NO_OP = 'no coordinated operation was sent';
    const opModerator = (operations: Array<Record<string, unknown>>) =>
      operations.length === 0 ? NO_OP : operations[0].moderatorPubkey;
    const fromOps = ({ operations }: { operations: Array<Record<string, unknown>> }) => opModerator(operations);
    const routes: Route[] = [
      { name: '/api/publish (resolution label)', path: '/api/publish',
        body: { kind: 1985, content: 'Reviewed', tags: resolutionTags }, recorded: fromOps, fallback: undefined },
      { name: '/api/decisions', path: '/api/decisions',
        body: { targetType: 'pubkey', targetId: 'b'.repeat(64), action: 'reviewed', reason: 'r' },
        recorded: ({ sqlLog }) => sqlLog.find(e => e.sql.includes('INSERT INTO moderation_decisions'))?.bindings[4],
        fallback: null },
      { name: '/api/decisions (event target)', path: '/api/decisions',
        body: { targetType: 'event', targetId: EVENT_ID, action: 'dismiss', reason: 'r' },
        // Two sinks: the review operation and the decisions row.
        recorded: ({ operations, sqlLog }) => [
          opModerator(operations),
          sqlLog.find(e => e.sql.includes('INSERT INTO moderation_decisions'))?.bindings[4],
        ],
        verified: [VERIFIED, VERIFIED], fallback: [undefined, null] },
      { name: '/api/confirm-auto-hide', path: '/api/confirm-auto-hide',
        body: { eventId: EVENT_ID }, recorded: fromOps, fallback: undefined },
      { name: '/api/moderate allow_event', path: '/api/moderate',
        body: { action: 'allow_event', eventId: EVENT_ID }, recorded: fromOps, fallback: undefined },
      { name: '/api/moderate delete_event', path: '/api/moderate',
        body: { action: 'delete_event', eventId: EVENT_ID }, recorded: fromOps, fallback: undefined },
    ];

    async function call(route: Route, opts: { token?: boolean; extra?: Record<string, unknown> }) {
      const { db, sqlLog } = createMockDB();
      const operations: Array<Record<string, unknown>> = [];
      const env = { ...createEnv(db, operations), MODERATOR_LOGIN_URL: 'https://login.example.test' };
      const response = await worker.fetch(new Request(`http://localhost${route.path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Key': TEST_ADMIN_KEY,
          ...(opts.token ? { 'X-Divine-Login-Token': 'tok' } : {}),
        },
        body: JSON.stringify({ ...route.body, ...opts.extra }),
      }), env as never, mockCtx);
      return { response, recorded: route.recorded({ operations, sqlLog }) };
    }

    const mismatchLines = (spy: { mock: { calls: unknown[][] } }) =>
      spy.mock.calls.filter(c => String(c[0]).includes('[moderator-identity]'));

    beforeEach(() => {
      __clearModeratorLoginCache();
      // Wrap the base stub once per test, not once per call.
      const baseFetch = mockFetch.getMockImplementation() as (i: unknown, o?: unknown) => Promise<unknown>;
      mockFetch.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) =>
        String(input).endsWith('/api/nostr')
          ? new Response(JSON.stringify({ result: VERIFIED }), { status: 200 })
          : baseFetch(input, init));
    });

    describe.each(routes)('$name', (route) => {
      it('records the verified moderator', async () => {
        const { response, recorded } = await call(route, { token: true });
        expect(response.status).toBe(200);
        expect(recorded).toEqual(route.verified ?? VERIFIED);
      });

      it('records the fallback without a verified login', async () => {
        const { response, recorded } = await call(route, {});
        expect(response.status).toBe(200);
        expect(recorded).toEqual(route.fallback);
      });

      it('ignores a body moderator, and logs no mismatch when nothing is verified', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        for (const claim of [FORGED, { forged: true }, ['e'.repeat(64)]]) {
          const { response, recorded } = await call(route, { extra: { moderatorPubkey: claim } });
          expect(response.status).toBe(200);
          expect(recorded).toEqual(route.fallback);
        }
        expect(mismatchLines(warn)).toEqual([]);
      });
    });

    it('/api/decisions logs one mismatch line and still succeeds when the body claims another moderator', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { response, recorded } = await call(routes.find(r => r.name === '/api/decisions')!, { token: true, extra: { moderatorPubkey: FORGED } });
      expect(response.status).toBe(200);
      expect(recorded).toBe(VERIFIED);
      expect(mismatchLines(warn)).toHaveLength(1);
    });
  });
});
