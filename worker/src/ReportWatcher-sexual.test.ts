import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReportWatcher, type ReportWatcherEnv, type ReportEvent } from './ReportWatcher';
import { createQuarantineIO } from './sexual-quarantine-io';
import { SexualQuarantine, OutsideVideoScope, ConfirmedAbsentTarget, TargetEvidenceLimit } from './sexual-quarantine';
import * as nip86 from './nip86';
import * as replay from './sexual-report-replay';
import * as relayProfile from './relay-profile';
import { finalizeEvent } from 'nostr-tools';
import worker from './index';

vi.mock('./sexual-quarantine-io', () => ({ createQuarantineIO: vi.fn() }));
const ID = '1'.repeat(64);
function fixture(enabled = 'true', data = new Map<string, unknown>(), initialAlarm: number | null = null) {
  let alarm = initialAlarm;
  const storage = {
    get: async (key: string) => structuredClone(data.get(key)),
    put: async (key: string, value: unknown) => { data.set(key, structuredClone(value)); },
    delete: async (key: string) => data.delete(key),
    list: async ({ prefix = '', limit = 1000, startAfter = '' } = {}) => new Map([...data].filter(([k]) => k.startsWith(prefix) && k > startAfter).sort(([a], [b]) => a.localeCompare(b)).slice(0, limit)),
    setAlarm: vi.fn(async (time: number) => { alarm = time; }),
    getAlarm: vi.fn(async () => alarm),
    deleteAlarm: async () => { alarm = null; },
  };
  const durable = { ...storage, transaction: async (fn: (tx: unknown) => unknown) => fn(storage) } as unknown as DurableObjectStorage;
  let ready: Promise<unknown> = Promise.resolve();
  const state = { storage: durable, blockConcurrencyWhile: (fn: () => unknown) => {
    ready = Promise.resolve(fn());
    return ready;
  }, waitUntil: vi.fn() } as unknown as DurableObjectState;
  const io = { snapshot: vi.fn(async () => ({ event: { id: ID }, assets: [] })), eventHold: vi.fn(async () => {}),
    mediaHold: vi.fn(async () => {}), verify: vi.fn(async () => true), restorationStatus: vi.fn(async () => 'visible' as const), review: vi.fn(async () => {}), recordDecision: vi.fn(async () => {}) };
  vi.mocked(createQuarantineIO).mockReturnValue(io);
  const env = { NOSTR_NSEC: 'test', RELAY_URL: 'wss://relay.test', AUTO_HIDE_ENABLED: 'true', SEXUAL_QUARANTINE_ENABLED: enabled } as ReportWatcherEnv;
  const watcher = new ReportWatcher(state, env);
  vi.spyOn(watcher as unknown as { hasBlockingHumanResolution(id: string, raw: boolean): Promise<boolean> }, 'hasBlockingHumanResolution').mockResolvedValue(false);
  const send = async (n: number, reason: string) => {
    await watcher.fetch(new Request('https://do/config', { method: 'PUT', body: JSON.stringify({ enabled: true, trustedClients: [], tiers: [{ kind: 'threshold', name: 'Adult', categories: ['NS-sexualContent'], threshold: 2, requireTrustedClient: false }] }) }));
    const event = finalizeEvent({ kind: 1984, created_at: 1, content: '', tags: [['e', ID, reason]] }, new Uint8Array(32).fill(n + 1));
    await (watcher as unknown as { handleReportEvent(e: ReportEvent): Promise<void> }).handleReportEvent(event as ReportEvent);
    return event as ReportEvent;
  };
  const workerEnv = { ...env, ADMIN_API_KEY: 'synthetic-admin-key',
    REPORT_WATCHER: { idFromName: () => 'singleton', get: () => ({ fetch: (request: Request) => watcher.fetch(request) }) } } as never;
  const cron = () => worker.scheduled({ scheduledTime: Date.now() } as ScheduledEvent, workerEnv, {} as ExecutionContext);
  return { watcher, io, send, durable, storage, state, env, data, ready, cron, workerEnv };
}
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('sexual quarantine watcher integration', () => {
  it('repairs a lost alarm through cron on the same stopped, admission-disabled object and converges pending holds', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const f = fixture('false'); await f.ready;
    const q = new SexualQuarantine(f.durable, f.io);
    await q.admit(ID, { id: '2'.repeat(64), pubkey: '3'.repeat(64), reason: 'nudity' }, 2);
    await q.admit(ID, { id: '4'.repeat(64), pubkey: '5'.repeat(64), reason: 'nudity' }, 2);
    f.io.eventHold.mockRejectedValueOnce(new Error('Unconfirmed event hold'));
    await q.advance(ID);
    await f.storage.setAlarm(1_030_000);
    await f.storage.deleteAlarm();
    const response = await f.watcher.fetch(new Request('https://do/status'));
    expect(await response.json()).toMatchObject({ status: { running: false } });
    expect(await f.storage.getAlarm()).toBeNull();

    await f.cron();
    expect(await f.storage.getAlarm()).toBe(1_030_000);
    expect((await q.get(ID))?.state).toBe('pending');
    expect(f.io.eventHold).toHaveBeenCalledTimes(1);
    expect(await (await f.watcher.fetch(new Request('https://do/status'))).json()).toMatchObject({ status: { running: false } });
    vi.setSystemTime(1_030_000);
    await f.watcher.alarm();
    expect((await q.get(ID))?.state).toBe('hidden');
  });

  it('keeps cron recovery idle when no durable jobs remain', async () => {
    const f = fixture('false', new Map([['sexual-jobs-exist', true]])); await f.ready;
    await f.cron();
    expect(await f.storage.getAlarm()).toBeNull();
  });

  it.each([1_001_000, 1_100_000])('preserves an existing alarm at %i through cron maintenance', async alarm => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const data = new Map<string, unknown>([['sexual-jobs-exist', true], [`sexual-job:${ID}`, true]]);
    const f = fixture('false', data, alarm); await f.ready;
    await f.cron();
    expect(await f.storage.getAlarm()).toBe(alarm);
  });

  it.each([
    '/api/report-watcher/internal/sexual-quarantine-maintenance',
    '/api/report-watcher/unused/../internal/sexual-quarantine-maintenance',
    '/api/report-watcher/unused/%2e%2e/internal/sexual-quarantine-maintenance',
    '/api/report-watcher\\internal\\sexual-quarantine-maintenance',
    '/api/report-watcher/%69nternal/sexual-quarantine-maintenance',
    '/api/report-watcher/%2finternal%2fsexual-quarantine-maintenance',
  ])('does not expose private maintenance through the authenticated Worker proxy at %s', async path => {
    const f = fixture('false'); await f.ready;
    await f.durable.put(`sexual-job:${ID}`, true);
    const response = await worker.fetch(new Request(`https://worker.test${path}`, {
      method: 'POST', headers: { 'X-Admin-Key': 'synthetic-admin-key' },
    }), f.workerEnv, {} as ExecutionContext);
    expect(response.status).toBe(404);
    expect(await f.storage.getAlarm()).toBeNull();
  });

  it('rearms a lost alarm on construction and retries pending holds with admission and watching disabled', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const f = fixture(); await f.ready;
    const q = new SexualQuarantine(f.durable, f.io);
    await q.admit(ID, { id: '2'.repeat(64), pubkey: '3'.repeat(64), reason: 'nudity' }, 2);
    await q.admit(ID, { id: '4'.repeat(64), pubkey: '5'.repeat(64), reason: 'nudity' }, 2);
    f.io.eventHold.mockRejectedValueOnce(new Error('Unconfirmed event hold'));
    await q.advance(ID);
    expect((await q.get(ID))?.state).toBe('pending');

    const restarted = fixture('false', f.data); await restarted.ready;
    const response = await restarted.watcher.fetch(new Request('https://do/status'));
    expect(await response.json()).toMatchObject({ status: { running: false } });
    expect(await restarted.storage.getAlarm()).toBe(1_030_000);
    vi.setSystemTime(1_030_000);
    await restarted.watcher.alarm();
    expect((await new SexualQuarantine(restarted.durable, restarted.io).get(ID))?.state).toBe('hidden');
  });

  it('leaves the alarm absent on construction when only the sticky job-history marker remains', async () => {
    const f = fixture('false', new Map([['sexual-jobs-exist', true]])); await f.ready;
    expect(await f.storage.getAlarm()).toBeNull();
  });

  it.each([1_001_000, 1_100_000])('preserves an existing alarm at %i on construction with durable jobs', async alarm => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const data = new Map<string, unknown>([['sexual-jobs-exist', true], [`sexual-job:${ID}`, true]]);
    const f = fixture('false', data, alarm); await f.ready;
    expect(await f.storage.getAlarm()).toBe(alarm);
  });

  it('accepts the engine queue cursor format on the authenticated proxy route', async () => {
    const f = fixture();
    const cursor = `sexual-review-v3:0:0000000000001000:${ID}`;
    const response = await f.watcher.fetch(new Request(`https://do/sexual-quarantine?cursor=${encodeURIComponent(cursor)}`));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ cases: [] });
  });
  it('archives confirmed absent targets without pinning the whole replay window', async () => {
    const f = fixture();
    f.io.snapshot.mockRejectedValue(new ConfirmedAbsentTarget());
    const event = await f.send(1, 'NS-sexualContent');
    vi.spyOn(relayProfile, 'queryRelay').mockResolvedValue({ success: true, events: [event] });
    await replay.replayAdultReports(f.durable, f.env.RELAY_URL,
      (report, category, target) => (f.watcher as unknown as { processAutoHide(e: ReportEvent, c: string, t: string, advance: boolean): Promise<void> }).processAutoHide(report, category, target, false), 10);
    expect(await f.durable.get('sexual-replay-through')).toBe(10);
    const prefix = `sexual-absent:${ID}:${event.id}`;
    expect(await f.durable.get(prefix)).toMatchObject({ targetId: ID, reportId: event.id, parts: 1 });
    expect(JSON.parse(await f.durable.get<string>(`${prefix}:part:0`) || 'null')).toEqual(JSON.parse(JSON.stringify(event)));
    expect(f.io.eventHold).not.toHaveBeenCalled();
  });

  it('archives permanently unadmittable target evidence without blocking unrelated replay', async () => {
    const f = fixture();
    f.io.snapshot.mockRejectedValue(new TargetEvidenceLimit());
    const event = await f.send(1, 'NS-sexualContent');
    vi.spyOn(relayProfile, 'queryRelay').mockResolvedValue({ success: true, events: [event] });
    await replay.replayAdultReports(f.durable, f.env.RELAY_URL,
      (report, category, target) => (f.watcher as unknown as { processAutoHide(e: ReportEvent, c: string, t: string, advance: boolean): Promise<void> }).processAutoHide(report, category, target, false), 10);
    expect(await f.durable.get('sexual-replay-through')).toBe(10);
    expect(await f.durable.get(`sexual-target-bound:${ID}:${event.id}`)).toMatchObject({ targetId: ID, reportId: event.id, parts: 1 });
    expect(f.io.eventHold).not.toHaveBeenCalled();
  });

  it('reuses the signed admission snapshot instead of reading the target twice', async () => {
    const f = fixture(); await f.send(1, 'NS-sexualContent');
    expect(f.io.snapshot).toHaveBeenCalledTimes(1);
  });

  it.each([['allow', 'allow_event'], ['review', 'false-positive']])('rejects unversioned %s while a case needs a reviewer decision', async (relayAction, humanAction) => {
    const f = fixture(); await f.send(1, 'NS-sexualContent'); await f.send(2, 'NS-sexualContent');
    const before = await new SexualQuarantine(f.durable, f.io).get(ID);
    const response = await f.watcher.fetch(new Request('https://do/event-visibility', {
      method: 'POST', body: JSON.stringify({ eventId: ID, relayAction, humanAction, reason: 'stale report view' }),
    }));
    expect(response.status).toBe(409);
    expect(await new SexualQuarantine(f.durable, f.io).get(ID)).toMatchObject({ revision: before!.revision, goal: 'hide' });
    expect(f.io.eventHold).not.toHaveBeenCalledWith(ID, false, expect.anything());
  });

  it('records generic reviewed without restoring unrelated legacy auto-hides', async () => {
    const f = fixture();
    await f.durable.put(`event-visibility:${ID}`, 'unresolved-hide');
    const rpc = vi.spyOn(nip86, 'callNip86Rpc').mockResolvedValue({ success: true });
    const response = await f.watcher.fetch(new Request('https://do/event-visibility', {
      method: 'POST', body: JSON.stringify({ eventId: ID, relayAction: 'review', humanAction: 'reviewed' }),
    }));
    expect(response.status).toBe(200);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('allows a separate base-ban release after the scoped restore is verified and recorded', async () => {
    const f = fixture(); await f.send(1, 'NS-sexualContent'); await f.send(2, 'NS-sexualContent');
    const q = new SexualQuarantine(f.durable, f.io);
    await q.decide(ID, (await q.get(ID))!.revision, 'restore', 'reviewer', 'Synthetic review');
    await q.advance(ID);
    const rpc = vi.spyOn(nip86, 'callNip86Rpc').mockResolvedValue({ success: true });
    const response = await f.watcher.fetch(new Request('https://do/event-visibility', {
      method: 'POST', body: JSON.stringify({ eventId: ID, relayAction: 'allow', humanAction: 'allow_event', reason: 'Lift separate base ban' }),
    }));
    expect(response.status).toBe(200);
    expect(rpc).toHaveBeenCalledWith('allowevent', [ID], f.env);
  });

  it.each(['restore', 'remove'] as const)('audits later reports without reversing a recorded %s', async decision => {
    const f = fixture(); await f.send(1, 'NS-sexualContent');
    const q = new SexualQuarantine(f.durable, f.io);
    await q.decide(ID, (await q.get(ID))!.revision, decision, 'reviewer', 'Synthetic decision');
    await q.advance(ID);
    const before = (await q.get(ID))!;
    expect(before.decisionRecordedAt).toBeDefined();
    const holdCalls = f.io.eventHold.mock.calls.length;
    vi.spyOn(f.watcher as unknown as { hasBlockingHumanResolution(id: string, raw: boolean): Promise<boolean> }, 'hasBlockingHumanResolution').mockResolvedValue(true);
    const later = await f.send(2, 'NS-sexualContent');
    await f.send(2, 'NS-sexualContent');
    expect(await q.get(ID)).toMatchObject({ goal: decision, revision: before.revision, state: before.state, reporters: 2 });
    expect(f.io.eventHold).toHaveBeenCalledTimes(holdCalls);
    const reports = (await q.history(ID)).filter(entry => (entry as { action?: string }).action === 'report');
    expect(reports).toHaveLength(2);
    expect(reports).toContainEqual(expect.objectContaining({ id: later.id, source: JSON.parse(JSON.stringify(later)) }));
  });

  it('returns a retryable server error for case-storage failures', async () => {
    const f = fixture(); await f.send(1, 'NS-sexualContent');
    vi.spyOn(SexualQuarantine.prototype, 'decide').mockRejectedValue(new Error('storage unavailable'));
    const response = await f.watcher.fetch(new Request(`https://do/sexual-quarantine/${ID}`, {
      method: 'POST', body: JSON.stringify({ revision: 1, decision: 'restore', actor: 'reviewer', reason: 'approved' }),
    }));
    expect(response.status).toBe(500);
  });
  it('keeps verified nonvideo reports on legacy enforcement while video quarantine is enabled', async () => {
    const f = fixture();
    f.io.snapshot.mockRejectedValue(new OutsideVideoScope());
    vi.spyOn(f.watcher as unknown as { countUniqueReporters(): Promise<number> }, 'countUniqueReporters').mockResolvedValue(2);
    const rpc = vi.spyOn(nip86, 'callNip86Rpc').mockResolvedValue({ success: true });
    await f.send(1, 'NS-sexualContent');
    expect(rpc).toHaveBeenCalledWith('banevent', [ID, expect.stringContaining('Auto-hidden: NS-sexualContent')], f.env);
    expect(await new SexualQuarantine(f.durable, f.io).get(ID)).toBeUndefined();
    expect(f.io.eventHold).not.toHaveBeenCalled();
  });

  it('keeps verified nonvideo legacy enforcement after quarantine admission is disabled', async () => {
    const f = fixture();
    f.env.SEXUAL_QUARANTINE_ENABLED = 'false';
    f.io.snapshot.mockRejectedValue(new OutsideVideoScope());
    vi.spyOn(f.watcher as unknown as { countUniqueReporters(): Promise<number> }, 'countUniqueReporters').mockResolvedValue(2);
    const rpc = vi.spyOn(nip86, 'callNip86Rpc').mockResolvedValue({ success: true });
    await f.send(1, 'NS-sexualContent');
    expect(rpc).toHaveBeenCalledWith('banevent', [ID, expect.stringContaining('Auto-hidden: NS-sexualContent')], f.env);
    expect(f.io.eventHold).not.toHaveBeenCalled();
  });

  it('retains replay on unknown targets then delivers verified nonvideo reports once', async () => {
    const f = fixture();
    f.io.snapshot.mockRejectedValue(new Error('Target unavailable'));
    vi.spyOn(f.watcher as unknown as { countUniqueReporters(): Promise<number> }, 'countUniqueReporters').mockResolvedValue(2);
    const rpc = vi.spyOn(nip86, 'callNip86Rpc').mockResolvedValue({ success: true });
    const event = await f.send(1, 'NS-sexualContent');
    vi.spyOn(relayProfile, 'queryRelay').mockResolvedValue({ success: true, events: [event] });
    const ingest = (report: ReportEvent, category: string, target: string) =>
      (f.watcher as unknown as { processAutoHide(e: ReportEvent, c: string, t: string, advance: boolean): Promise<void> }).processAutoHide(report, category, target, false);
    await expect(replay.replayAdultReports(f.durable, f.env.RELAY_URL, ingest, 10)).rejects.toThrow();
    expect(await f.durable.get('sexual-replay-through')).toBeUndefined();
    expect(rpc).not.toHaveBeenCalled();
    f.io.snapshot.mockRejectedValue(new OutsideVideoScope());
    await replay.replayAdultReports(f.durable, f.env.RELAY_URL, ingest, 10);
    await replay.replayAdultReports(f.durable, f.env.RELAY_URL, ingest, 30);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(await f.durable.get('sexual-replay-through')).toBe(30);
    expect(f.io.eventHold).not.toHaveBeenCalled();
  });

  it('does not pin replay on untrusted reports for unavailable targets', async () => {
    const f = fixture();
    f.io.snapshot.mockRejectedValue(new Error('Target unavailable'));
    await f.watcher.fetch(new Request('https://do/config', { method: 'PUT', body: JSON.stringify({
      enabled: true, trustedClients: ['Divine'], tiers: [{ kind: 'threshold', name: 'Adult', categories: ['NS-sexualContent'], threshold: 2, requireTrustedClient: true }],
    }) }));
    const event = finalizeEvent({ kind: 1984, created_at: 1, content: '', tags: [['e', ID, 'NS-sexualContent'], ['client', 'Untrusted']] }, new Uint8Array(32).fill(9));
    vi.spyOn(relayProfile, 'queryRelay').mockResolvedValue({ success: true, events: [event] });
    await replay.replayAdultReports(f.durable, f.env.RELAY_URL,
      (report, category, target) => (f.watcher as unknown as { processAutoHide(e: ReportEvent, c: string, t: string, advance: boolean): Promise<void> }).processAutoHide(report, category, target, false), 10);
    expect(f.io.snapshot).not.toHaveBeenCalled();
    expect(await f.durable.get('sexual-replay-through')).toBe(10);
    expect(await new SexualQuarantine(f.durable, f.io).get(ID)).toBeUndefined();
  });

  it('preserves one skipped audit for an untrusted adult report without target lookup', async () => {
    const f = fixture();
    const audit = vi.spyOn(f.watcher as unknown as { logDecision(d: object): Promise<boolean> }, 'logDecision').mockResolvedValue(true);
    await f.watcher.fetch(new Request('https://do/config', { method: 'PUT', body: JSON.stringify({
      enabled: true, trustedClients: ['Divine'], tiers: [{ kind: 'threshold', name: 'Adult', categories: ['nudity'], threshold: 2, requireTrustedClient: true }],
    }) }));
    const event = finalizeEvent({ kind: 1984, created_at: 1, content: '', tags: [['e', ID, 'nudity'], ['client', 'Untrusted']] }, new Uint8Array(32).fill(9));
    const ingest = () => (f.watcher as unknown as { processAutoHide(e: ReportEvent, c: string, t: string): Promise<void> }).processAutoHide(event as ReportEvent, 'nudity', ID);
    await ingest(); await ingest();
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'auto_hide_skipped', reportId: event.id, targetId: ID }));
    expect(f.io.snapshot).not.toHaveBeenCalled();
    expect(f.io.eventHold).not.toHaveBeenCalled();
  });

  it('recovers uncertain non-video reports from durable replay after admission is disabled', async () => {
    const f = fixture();
    f.env.SEXUAL_QUARANTINE_ENABLED = 'false';
    f.io.snapshot.mockRejectedValue(new Error('Target read unavailable'));
    const event = await f.send(1, 'NS-sexualContent');
    const actualReplay = replay.replayAdultReports;
    vi.spyOn(replay, 'replayAdultReports').mockImplementation((storage, url, ingest) => actualReplay(storage, url, ingest, 10));
    vi.spyOn(relayProfile, 'queryRelay').mockResolvedValue({ success: true, events: [event] });
    vi.spyOn(f.watcher as unknown as { connectToRelay(): void }, 'connectToRelay').mockImplementation(() => {});
    (f.watcher as unknown as { running: boolean }).running = true;
    await f.watcher.alarm();
    expect(await f.durable.get('sexual-replay-window')).toBeDefined();
    expect(await f.durable.get('sexual-replay-through')).toBeUndefined();
    f.io.snapshot.mockRejectedValue(new OutsideVideoScope());
    vi.spyOn(f.watcher as unknown as { countUniqueReporters(): Promise<number> }, 'countUniqueReporters').mockResolvedValue(2);
    const rpc = vi.spyOn(nip86, 'callNip86Rpc').mockResolvedValue({ success: true });
    await f.watcher.alarm(); await f.watcher.alarm();
    expect(await f.durable.get('sexual-replay-through')).toBe(10);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith('banevent', [ID, expect.stringContaining('Auto-hidden: NS-sexualContent')], f.env);
    expect(f.io.eventHold).not.toHaveBeenCalled();
    expect(await new SexualQuarantine(f.durable, f.io).get(ID)).toBeUndefined();
  });

  it('does not pin replay on a report that can never be admitted', async () => {
    const f = fixture();
    await f.watcher.fetch(new Request('https://do/config', { method: 'PUT', body: JSON.stringify({
      enabled: true, trustedClients: [], tiers: [{ kind: 'threshold', name: 'Adult', categories: ['NS-sexualContent'], threshold: 2, requireTrustedClient: false }],
    }) }));
    const oversized = finalizeEvent({ kind: 1984, created_at: 1, content: 'x'.repeat(70_000), tags: [['e', ID, 'NS-sexualContent']] }, new Uint8Array(32).fill(9));
    vi.spyOn(relayProfile, 'queryRelay').mockResolvedValue({ success: true, events: [oversized] });
    await replay.replayAdultReports(f.durable, f.env.RELAY_URL,
      (report, category, target) => (f.watcher as unknown as { processAutoHide(e: ReportEvent, c: string, t: string, advance: boolean): Promise<void> }).processAutoHide(report, category, target, false), 10);
    expect(await f.durable.get('sexual-replay-through')).toBe(10);
    expect(f.io.snapshot).not.toHaveBeenCalled();
    expect(await new SexualQuarantine(f.durable, f.io).get(ID)).toBeUndefined();
  });

  it('skips invalid target identifiers before storage and transport work', async () => {
    const f = fixture();
    await f.watcher.fetch(new Request('https://do/config', { method: 'PUT', body: JSON.stringify({
      enabled: true, trustedClients: [], tiers: [{ kind: 'threshold', name: 'Adult', categories: ['nudity'], threshold: 2, requireTrustedClient: false }],
    }) }));
    const event = finalizeEvent({ kind: 1984, created_at: 1, content: '', tags: [['e', 'invalid-target', 'nudity']] }, new Uint8Array(32).fill(9));
    vi.spyOn(relayProfile, 'queryRelay').mockResolvedValue({ success: true, events: [event] });
    await replay.replayAdultReports(f.durable, f.env.RELAY_URL,
      (report, category, target) => (f.watcher as unknown as { processAutoHide(e: ReportEvent, c: string, t: string, advance: boolean): Promise<void> }).processAutoHide(report, category, target, false), 10);
    expect(await f.durable.get('sexual-replay-through')).toBe(10);
    expect(f.io.snapshot).not.toHaveBeenCalled();
    expect(f.io.eventHold).not.toHaveBeenCalled();
  });

  it('preserves exact-category legacy eligibility when the video tier rejects the client', async () => {
    const f = fixture();
    f.io.snapshot.mockRejectedValue(new OutsideVideoScope());
    vi.spyOn(f.watcher as unknown as { countUniqueReporters(): Promise<number> }, 'countUniqueReporters').mockResolvedValue(2);
    const rpc = vi.spyOn(nip86, 'callNip86Rpc').mockResolvedValue({ success: true });
    await f.watcher.fetch(new Request('https://do/config', { method: 'PUT', body: JSON.stringify({
      enabled: true, trustedClients: ['Divine'], tiers: [
        { kind: 'threshold', name: 'Video', categories: ['NS-sexualContent'], threshold: 2, requireTrustedClient: true },
        { kind: 'threshold', name: 'Other', categories: ['nudity'], threshold: 2, requireTrustedClient: false },
      ],
    }) }));
    const event = finalizeEvent({ kind: 1984, created_at: 1, content: '', tags: [['e', ID, 'nudity']] }, new Uint8Array(32).fill(9));
    await (f.watcher as unknown as { handleReportEvent(e: ReportEvent): Promise<void> }).handleReportEvent(event as ReportEvent);
    expect(rpc).toHaveBeenCalledWith('banevent', [ID, expect.stringContaining('Auto-hidden: nudity')], f.env);
    expect(f.io.eventHold).not.toHaveBeenCalled();
  });

  it('preserves the count semantics of accepted fractional legacy thresholds', async () => {
    const f = fixture();
    const response = await f.watcher.fetch(new Request('https://do/config', { method: 'PUT', body: JSON.stringify({
      enabled: true, trustedClients: [], tiers: [
        { kind: 'threshold', name: 'Legacy fractional', categories: ['nudity'], threshold: 2.5, requireTrustedClient: false },
      ],
    }) }));
    expect(response.status).toBe(200);
    const event = finalizeEvent({ kind: 1984, created_at: 1, content: '', tags: [['e', ID, 'nudity']] }, new Uint8Array(32).fill(9));
    await (f.watcher as unknown as { handleReportEvent(e: ReportEvent): Promise<void> }).handleReportEvent(event as ReportEvent);
    expect(await new SexualQuarantine(f.durable, f.io).get(ID)).toMatchObject({ reporters: 1, threshold: 3 });
  });

  it('uses the exact adult category policy for video admission and threshold', async () => {
    const f = fixture();
    await f.watcher.fetch(new Request('https://do/config', { method: 'PUT', body: JSON.stringify({
      enabled: true, trustedClients: ['Divine'], tiers: [
        { kind: 'threshold', name: 'Strict', categories: ['NS-sexualContent'], threshold: 3, requireTrustedClient: true },
        { kind: 'threshold', name: 'Nudity', categories: ['nudity'], threshold: 5, requireTrustedClient: false },
      ],
    }) }));
    const event = finalizeEvent({ kind: 1984, created_at: 1, content: '', tags: [['e', ID, 'nudity']] }, new Uint8Array(32).fill(9));
    await (f.watcher as unknown as { handleReportEvent(e: ReportEvent): Promise<void> }).handleReportEvent(event as ReportEvent);
    expect(await new SexualQuarantine(f.durable, f.io).get(ID)).toMatchObject({ reporters: 1, threshold: 5 });
  });

  it('does not bypass a stricter exact video policy through another adult alias', async () => {
    const f = fixture();
    await f.watcher.fetch(new Request('https://do/config', { method: 'PUT', body: JSON.stringify({
      enabled: true, trustedClients: ['Divine'], tiers: [
        { kind: 'threshold', name: 'Broad', categories: ['nudity'], threshold: 2, requireTrustedClient: false },
        { kind: 'threshold', name: 'Strict', categories: ['NS-sexualContent'], threshold: 5, requireTrustedClient: true },
      ],
    }) }));
    const send = async (trusted: boolean) => {
      const event = finalizeEvent({ kind: 1984, created_at: 1, content: '', tags: [['e', ID, 'NS-sexualContent'], ...(trusted ? [['client', 'Divine']] : [])] }, new Uint8Array(32).fill(trusted ? 8 : 9));
      await (f.watcher as unknown as { handleReportEvent(e: ReportEvent): Promise<void> }).handleReportEvent(event as ReportEvent);
    };
    await send(false);
    expect(await new SexualQuarantine(f.durable, f.io).get(ID)).toBeUndefined();
    await send(true);
    expect(await new SexualQuarantine(f.durable, f.io).get(ID)).toMatchObject({ reporters: 1, threshold: 5 });
  });

  it('retains legacy processed-report dedup across watcher restart', async () => {
    const f = fixture();
    f.io.snapshot.mockRejectedValue(new OutsideVideoScope());
    vi.spyOn(f.watcher as unknown as { countUniqueReporters(): Promise<number> }, 'countUniqueReporters').mockResolvedValue(2);
    const rpc = vi.spyOn(nip86, 'callNip86Rpc').mockResolvedValue({ success: true });
    await f.send(1, 'NS-sexualContent');
    const restarted = fixture('true', f.data);
    restarted.io.snapshot.mockRejectedValue(new OutsideVideoScope());
    vi.spyOn(restarted.watcher as unknown as { countUniqueReporters(): Promise<number> }, 'countUniqueReporters').mockResolvedValue(2);
    await restarted.send(1, 'NS-sexualContent');
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(restarted.io.snapshot).not.toHaveBeenCalled();
  });

  it('leaves generic non-video moderation with its existing owner', async () => {
    const f = fixture();
    f.io.snapshot.mockRejectedValueOnce(new OutsideVideoScope());
    await f.send(1, 'NS-sexualContent');
    const rpc = vi.spyOn(nip86, 'callNip86Rpc').mockResolvedValue({ success: true });
    for (const [relayAction, humanAction] of [['hide', 'hide_event'], ['allow', 'allow_event'], ['review', 'dismiss_report']]) {
      const response = await f.watcher.fetch(new Request('https://do/event-visibility', {
        method: 'POST', body: JSON.stringify({ eventId: ID, relayAction, humanAction, reason: 'other stream decision' }),
      }));
      expect(response.status).toBe(200);
    }
    expect(rpc).toHaveBeenCalledWith('banevent', [ID, 'other stream decision'], expect.anything());
    expect(rpc).toHaveBeenCalledWith('allowevent', [ID], expect.anything());
    expect(f.io.eventHold).not.toHaveBeenCalled();
  });

  it('rejects an unversioned legacy restore after a newer human remove', async () => {
    const f = fixture(); await f.send(1, 'NS-sexualContent'); await f.send(2, 'NS-sexualContent');
    const q = new SexualQuarantine(f.durable, f.io);
    await q.decide(ID, (await q.get(ID))!.revision, 'remove', 'reviewer', 'Explicit activity confirmed');
    await q.advance(ID);
    const response = await f.watcher.fetch(new Request('https://do/event-visibility', {
      method: 'POST', body: JSON.stringify({ eventId: ID, relayAction: 'allow', humanAction: 'allow_event', reason: 'old delivery' }),
    }));
    expect(response.status).toBe(409);
    expect((await q.get(ID))?.goal).toBe('remove');
    expect(f.io.eventHold).not.toHaveBeenCalledWith(ID, false, expect.anything());
  });

  it('keeps unrelated human hides independent from the sexual case', async () => {
    const f = fixture(); await f.send(1, 'NS-sexualContent');
    const rpc = vi.spyOn(nip86, 'callNip86Rpc').mockResolvedValue({ success: true });
    await f.watcher.fetch(new Request('https://do/event-visibility', {
      method: 'POST', body: JSON.stringify({ eventId: ID, relayAction: 'hide', humanAction: 'hide_event', reason: 'another policy' }),
    }));
    expect(rpc).toHaveBeenCalledWith('banevent', [ID, 'another policy'], expect.anything());
    expect((await new SexualQuarantine(f.durable, f.io).get(ID))?.goal).toBe('review');
  });

  it('does not admit a forged report from the live subscription', async () => {
    const f = fixture(); await f.send(1, 'NS-sexualContent');
    const event = finalizeEvent({ kind: 1984, created_at: 1, content: '', tags: [['e', ID, 'nudity']] }, new Uint8Array(32).fill(5));
    await (f.watcher as unknown as { handleReportEvent(e: ReportEvent): Promise<void> }).handleReportEvent({ ...event, content: 'tampered' } as ReportEvent);
    expect((await new SexualQuarantine(f.durable, f.io).get(ID))?.reporters).toBe(1);
  });

  it('never falls back to legacy adult bans after quarantine admission is disabled', async () => {
    const f = fixture(); await f.send(1, 'NS-sexualContent');
    f.env.SEXUAL_QUARANTINE_ENABLED = 'false';
    const legacy = vi.spyOn(f.watcher as unknown as { processThresholdAutoHide(): Promise<void> }, 'processThresholdAutoHide').mockResolvedValue();
    await f.send(2, 'NS-sexualContent');
    expect(legacy).not.toHaveBeenCalled();
    expect((await new SexualQuarantine(f.durable, f.io).get(ID))?.reporters).toBe(1);
  });

  it('admits aliases to one durable case and schedules recovery', async () => {
    const f = fixture();
    await f.send(1, 'NS-sexualContent'); await f.send(2, 'nudity');
    const c = await new SexualQuarantine(f.durable, f.io).get(ID);
    expect(c?.state).toBe('hidden');
    expect(c?.reporters).toBe(2);
    expect(f.storage.setAlarm).toHaveBeenCalled();
  });

  it('does not postpone a pending alarm as admitted reports keep arriving', async () => {
    const f = fixture();
    // A pending reconnect, or the previous report's recovery pass.
    const pending = Date.now() + 1000;
    await f.storage.setAlarm(pending);
    await f.send(1, 'NS-sexualContent'); await f.send(2, 'nudity'); await f.send(3, 'NS-sexualContent');
    expect(await f.storage.getAlarm()).toBe(pending);
  });

  it('resumes durable work while report watching is stopped', async () => {
    const f = fixture();
    const q = new SexualQuarantine(f.durable, f.io);
    await q.admit(ID, { id: '2'.repeat(64), pubkey: '3'.repeat(64), reason: 'nudity' }, 2);
    await q.admit(ID, { id: '4'.repeat(64), pubkey: '5'.repeat(64), reason: 'nudity' }, 2);
    await f.watcher.alarm();
    expect((await q.get(ID))?.state).toBe('hidden');
  });

  it('keeps the watcher alarm running when case recovery fails', async () => {
    const f = fixture();
    await f.durable.put('sexual-jobs-exist', true);
    await f.durable.put(`sexual-job:${ID}`, true);
    vi.spyOn(SexualQuarantine.prototype, 'tick').mockRejectedValue(new Error('storage unavailable'));
    const connect = vi.spyOn(f.watcher as unknown as { connectToRelay(): void }, 'connectToRelay').mockImplementation(() => {});
    (f.watcher as unknown as { running: boolean }).running = true;
    await expect(f.watcher.alarm()).resolves.toBeUndefined();
    expect(connect).toHaveBeenCalled();
    expect(f.storage.setAlarm).toHaveBeenCalled();
  });

  it('reconnects the watcher before slow case recovery and replay', async () => {
    const f = fixture();
    await f.watcher.fetch(new Request('https://do/config', { method: 'PUT', body: JSON.stringify({ enabled: true, trustedClients: [], tiers: [] }) }));
    await f.durable.put('sexual-jobs-exist', true);
    const order: string[] = [];
    vi.spyOn(SexualQuarantine.prototype, 'tick').mockImplementation(async () => { order.push('tick'); });
    vi.spyOn(replay, 'replayAdultReports').mockImplementation(async () => { order.push('replay'); });
    vi.spyOn(f.watcher as unknown as { connectToRelay(): void }, 'connectToRelay').mockImplementation(() => { order.push('connect'); });
    (f.watcher as unknown as { running: boolean }).running = true;
    await f.watcher.alarm();
    expect(order).toEqual(['connect', 'tick', 'replay']);
  });

  it('replays no report created in a stopped period, saved or still waiting for its connect', async () => {
    const adult = (n: number, createdAt: number) => finalizeEvent({ kind: 1984, created_at: createdAt, content: '',
      tags: [['e', String(n).repeat(64), 'NS-sexualContent']] }, new Uint8Array(32).fill(n)) as ReportEvent;
    const stopped = adult(2, 100);
    // After the stop's margin too (it runs to 120 s past the start).
    const normal = adult(3, 280);
    for (const stopState of [
      { 'report-catchup-stopped-periods': [{ after: 50, until: 270 }] },
      // A start whose connect has not planned yet: the stop marker and the start time.
      { 'report-watcher-deliberate-stop': 50, 'report-watcher-start-after-stop': 150 },
    ]) {
      const f = fixture(); await f.ready;
      await f.watcher.fetch(new Request('https://do/config', { method: 'PUT', body: JSON.stringify({ enabled: true, trustedClients: [], tiers: [] }) }));
      for (const [key, value] of Object.entries(stopState)) await f.durable.put(key, value);
      const actualReplay = replay.replayAdultReports;
      vi.spyOn(replay, 'replayAdultReports').mockImplementation((storage, url, ingest) => actualReplay(storage, url, ingest, 300));
      vi.spyOn(relayProfile, 'queryRelay').mockResolvedValue({ success: true, events: [normal, stopped] });
      vi.spyOn(f.watcher as unknown as { connectToRelay(): void }, 'connectToRelay').mockImplementation(() => {});
      const processed = vi.spyOn(f.watcher as unknown as { processAutoHide(e: ReportEvent): Promise<void> }, 'processAutoHide').mockResolvedValue();
      (f.watcher as unknown as { running: boolean }).running = true;
      await f.watcher.alarm();
      expect(processed.mock.calls.map(call => call[0].id)).toEqual([normal.id]);
      expect(await f.durable.get('sexual-replay-through')).toBe(300);
      vi.restoreAllMocks();
    }
  });

  it('a stop during a replay processes no further report and keeps the replay cursor', async () => {
    const adult = (n: number, createdAt: number) => finalizeEvent({ kind: 1984, created_at: createdAt, content: '',
      tags: [['e', String(n).repeat(64), 'NS-sexualContent']] }, new Uint8Array(32).fill(n)) as ReportEvent;
    const first = adult(4, 200);
    const second = adult(5, 190);
    const f = fixture(); await f.ready;
    await f.watcher.fetch(new Request('https://do/config', { method: 'PUT', body: JSON.stringify({ enabled: true, trustedClients: [], tiers: [] }) }));
    const actualReplay = replay.replayAdultReports;
    vi.spyOn(replay, 'replayAdultReports').mockImplementation((storage, url, ingest) => actualReplay(storage, url, ingest, 300));
    vi.spyOn(relayProfile, 'queryRelay').mockResolvedValue({ success: true, events: [first, second] });
    vi.spyOn(f.watcher as unknown as { connectToRelay(): void }, 'connectToRelay').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const watcher = f.watcher as unknown as { running: boolean };
    const processed = vi.spyOn(f.watcher as unknown as { processAutoHide(e: ReportEvent): Promise<void> }, 'processAutoHide')
      .mockImplementation(async () => { watcher.running = false; });
    watcher.running = true;
    await f.watcher.alarm();
    expect(processed.mock.calls.map(call => call[0].id)).toEqual([first.id]);
    expect(await f.durable.get('sexual-replay-through')).toBeUndefined();
    expect(await f.durable.get('sexual-replay-window')).toBeDefined();
  });

  it('a stop and a start during one replay run: the next report from that stop is skipped', async () => {
    const adult = (n: number, createdAt: number) => finalizeEvent({ kind: 1984, created_at: createdAt, content: '',
      tags: [['e', String(n).repeat(64), 'NS-sexualContent']] }, new Uint8Array(32).fill(n)) as ReportEvent;
    const first = adult(6, 200);
    const second = adult(7, 190);
    const f = fixture(); await f.ready;
    await f.watcher.fetch(new Request('https://do/config', { method: 'PUT', body: JSON.stringify({ enabled: true, trustedClients: [], tiers: [] }) }));
    const actualReplay = replay.replayAdultReports;
    vi.spyOn(replay, 'replayAdultReports').mockImplementation((storage, url, ingest) => actualReplay(storage, url, ingest, 300));
    vi.spyOn(relayProfile, 'queryRelay').mockResolvedValue({ success: true, events: [first, second] });
    vi.spyOn(f.watcher as unknown as { connectToRelay(): void }, 'connectToRelay').mockImplementation(() => {});
    // While the first report is processed, a stop at 180 and a start at 195
    // land; no connect has consumed that stop yet.
    const processed = vi.spyOn(f.watcher as unknown as { processAutoHide(e: ReportEvent): Promise<void> }, 'processAutoHide')
      .mockImplementation(async () => {
        if (processed.mock.calls.length > 1) return;
        await f.durable.put('report-watcher-deliberate-stop', 180);
        await f.durable.put('report-watcher-start-after-stop', 195);
      });
    (f.watcher as unknown as { running: boolean }).running = true;
    await f.watcher.alarm();
    expect(processed.mock.calls.map(call => call[0].id)).toEqual([first.id]);
  });

  it('does not admit new replay reports while watching is stopped', async () => {
    const f = fixture(); await f.send(1, 'NS-sexualContent');
    const replayReports = vi.spyOn(replay, 'replayAdultReports').mockResolvedValue();
    await f.watcher.alarm();
    expect(replayReports).not.toHaveBeenCalled();
  });

  it('requires a current revision for reviewer decisions', async () => {
    const f = fixture(); await f.send(1, 'NS-sexualContent');
    const response = await f.watcher.fetch(new Request(`https://do/sexual-quarantine/${ID}`, {
      method: 'POST', body: JSON.stringify({ revision: 0, decision: 'restore', actor: 'reviewer', reason: 'approved' }),
    }));
    expect(response.status).toBe(409);
  });

  it('retains failed human-decision projection for retry after acknowledging saved intent', async () => {
    const f = fixture(); await f.send(1, 'NS-sexualContent'); await f.send(2, 'NS-sexualContent');
    f.io.recordDecision.mockRejectedValue(new Error('Projection unavailable'));
    const response = await f.watcher.fetch(new Request(`https://do/sexual-quarantine/${ID}`, {
      method: 'POST', body: JSON.stringify({ revision: 2, decision: 'restore', actor: 'reviewer', reason: 'approved' }),
    }));
    expect(response.status).toBe(202);
    expect(f.io.recordDecision).not.toHaveBeenCalled();
    const q = new SexualQuarantine(f.durable, f.io);
    await q.advance(ID);
    expect(f.io.recordDecision).toHaveBeenCalled();
    expect((await q.get(ID))?.decisionRecordedAt).toBeUndefined();
  });

  it.each(['auto', ' auto ', '   '])('rejects automated or blank actor %j on the human case-decision endpoint', async actor => {
    const f = fixture(); await f.send(1, 'NS-sexualContent');
    const response = await f.watcher.fetch(new Request(`https://do/sexual-quarantine/${ID}`, {
      method: 'POST', body: JSON.stringify({ revision: 1, decision: 'restore', actor, reason: 'approved' }),
    }));
    expect(response.status).toBe(400);
    expect((await new SexualQuarantine(f.durable, f.io).get(ID))?.actor).toBeUndefined();
  });

  it('returns saved intent and an awaited alarm before slow enforcement starts', async () => {
    const f = fixture(); await f.send(1, 'NS-sexualContent');
    f.io.eventHold.mockImplementation(async () => { throw new Error('Slow enforcement must run on the alarm'); });
    const response = await f.watcher.fetch(new Request(`https://do/sexual-quarantine/${ID}`, {
      method: 'POST', body: JSON.stringify({ revision: 1, decision: 'restore', actor: 'reviewer', reason: 'approved' }),
    }));
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ actor: 'reviewer', goal: 'restore', state: 'pending', revision: 2 });
    expect(await new SexualQuarantine(f.durable, f.io).get(ID)).toMatchObject({ goal: 'restore', revision: 2 });
    expect(await f.storage.getAlarm()).not.toBeNull();
    expect(f.io.eventHold).not.toHaveBeenCalled();
    expect(f.state.waitUntil).not.toHaveBeenCalled();
  });

  it('versioned human restore coordinates the independent holds', async () => {
    const f = fixture(); await f.send(1, 'NS-sexualContent'); await f.send(2, 'NS-sexualContent');
    const response = await f.watcher.fetch(new Request(`https://do/sexual-quarantine/${ID}`, {
      method: 'POST', body: JSON.stringify({ revision: 2, decision: 'restore', actor: 'reviewer', reason: 'approved' }),
    }));
    expect(response.status).toBe(202);
    await new SexualQuarantine(f.durable, f.io).tick();
    expect(f.io.eventHold).toHaveBeenLastCalledWith(ID, false, 3);
  });
});
