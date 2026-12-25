// ABOUTME: Durable Object for watching NIP-56 content reports (kind 1984)
// ABOUTME: Maintains persistent WebSocket to relay for auto-hide functionality

import { verifyEvent, type Event as NostrEvent } from 'nostr-tools';
import { callNip86Rpc, type Nip86Env } from './nip86';
import { ensureSchema } from './db';
import {
  REPORT_PROCESSING_GRACE_SECONDS,
  REPORT_RETRY_BACKOFF_SECONDS,
  REPORT_RETRY_BATCH_SIZE,
  REPORT_RETRY_KEYCAST_TIMEOUT_MS,
  REPORT_RETRY_MAX_ATTEMPTS,
  findAbandonedReports,
  findUnprocessedReportIds,
  markReportProcessed,
  markRetryAlerted,
  markRetryAttempt,
  refundRetryAttempt,
  reportArrivalStatements,
} from './report-arrivals';
import { metaStatement, readMeta, reportIndexRefStatements, reportIndexRowStatements, runStatements, type ReportIndexSource, type SignedReport } from './report-index';
import {
  CATCHUP_INDEX_BATCH_SIZE,
  CATCHUP_STOPPED_PERIODS_KEY,
  CATCHUP_WINDOWS_KEY,
  addPendingWindow,
  addStoppedPeriod,
  inStoppedPeriod,
  stopPeriodFor,
  stoppedPeriodMergeAlertText,
  stoppedPeriodReachFloor,
  type StoppedPeriod,
  planCatchUpWindow,
  reportHandlerEnabled,
  runPendingCatchUp,
  type CatchUpSummary,
  type CatchUpWindow,
} from './report-catchup';
import { queryRelay } from './relay-profile';
import { sendReportIndexAlert } from './report-index-alerts';
import { type EventVisibilityOperation, type EventVisibilityResult } from './event-visibility';
import { markHumanAction, markHumanReviewed } from './human-decision';
import {
  AUTO_HIDE_ACTION,
  AUTO_HIDE_TIER_KINDS,
  isImmediateAutoHideTier,
  isThresholdAutoHideTier,
  type AutoHideConfig,
  type AutoHideTier,
} from '../../shared/autohide';
import { getReportedList } from '../../shared/list-report';
import { ageReviewCategory } from '../../shared/report-classification';
import { AUTOMATED_MODERATOR } from '../../shared/automated-decision';
import { isLowerHex64 } from './hex';
import { canonicalHex64 } from '../../shared/hex-id';
import { type KeycastEnv } from './keycast-client';
import { KeycastLookupTimeoutError, openReportedAgeReviewCase } from './reported-age-review';
import { SexualQuarantine, OutsideVideoScope, ConfirmedAbsentTarget, TargetEvidenceLimit, QuarantineConflict, adultSexualCategory, type QuarantineSnapshot } from './sexual-quarantine';
import { createQuarantineIO, type SexualQuarantineEnv } from './sexual-quarantine-io';
import { replayAdultReports, replayReachFloor, reportCategory } from './sexual-report-replay';

const UNRESOLVED_AUTO_HIDE_VISIBILITY = 'unresolved-hide';
const UNRESOLVED_HUMAN_HIDE_VISIBILITY = 'hide-unresolved';

/**
 * Extended environment for ReportWatcher DO
 */
export interface ReportWatcherEnv extends Nip86Env, KeycastEnv, SexualQuarantineEnv {
  DB?: D1Database;
  AUTO_HIDE_ENABLED?: string;
  TRUSTED_CLIENTS?: string;
  SLACK_WEBHOOK_URL?: string;
  ENVIRONMENT?: string;
}

export async function hasLatestHumanRestore(db: D1Database, targetEventId: string): Promise<boolean> {
  const row = await db.prepare(`
    SELECT 1 FROM moderation_targets
    WHERE target_id = ?
      AND ever_human_reviewed = 1
      AND last_human_action IN (
        'allow_event',
        'restore_event',
        'auto_hide_restored',
        'sexual_quarantine_restore'
      )
  `).bind(targetEventId).first();
  return row !== null;
}

async function getAutoHideState(db: D1Database, targetEventId: string): Promise<{
  last_human_action: string | null;
  auto_hide_action: string | null;
} | null> {
  return db.prepare(`
    SELECT
      (SELECT last_human_action FROM moderation_targets WHERE target_id = ?) AS last_human_action,
      (SELECT action FROM moderation_decisions
       WHERE target_type = 'event' AND target_id = ?
          AND action IN (?, ?, ?, ?, ?, ?)
       ORDER BY id DESC LIMIT 1) AS auto_hide_action
  `).bind(
    targetEventId,
    targetEventId,
    AUTO_HIDE_ACTION.hidden,
    AUTO_HIDE_ACTION.unresolved,
    AUTO_HIDE_ACTION.restoreFailed,
    AUTO_HIDE_ACTION.reversed,
    AUTO_HIDE_ACTION.restored,
    AUTO_HIDE_ACTION.confirmed,
  ).first<{ last_human_action: string | null; auto_hide_action: string | null }>();
}

export async function hasActiveAutoHide(db: D1Database, targetEventId: string): Promise<boolean> {
  const row = await getAutoHideState(db, targetEventId);
  return row?.auto_hide_action === AUTO_HIDE_ACTION.hidden
    && row.last_human_action === null;
}

async function canConfirmAutoHide(db: D1Database, targetEventId: string): Promise<boolean> {
  const row = await getAutoHideState(db, targetEventId);
  return row !== null
    && (row.auto_hide_action === AUTO_HIDE_ACTION.hidden
      || row.auto_hide_action === AUTO_HIDE_ACTION.unresolved)
    && (row.last_human_action === null || ['hide_event', 'delete_event'].includes(row.last_human_action));
}

/**
 * Status of the ReportWatcher
 */
export interface ReportWatcherStatus {
  running: boolean;
  connected: boolean;
  connectedAt: number | null;
  lastEventAt: number | null;
  eventsProcessed: number;
  eventsAutoHidden: number;
  autoHideEnabled: boolean;
  reconnectAttempts: number;
  /**
   * Epoch milliseconds (like connectedAt) of the last explicit /stop, or null if the watcher was never
   * deliberately stopped (or has been started since). Lets the health check
   * tell a deliberate stop from a watcher that was never started.
   */
  deliberatelyStoppedAt: number | null;
}

/**
 * NIP-56 Report event structure (kind 1984)
 */
export interface ReportEvent {
  id: string;
  pubkey: string;  // Reporter's pubkey
  kind: 1984;
  content: string;
  tags: string[][];
  created_at: number;
  sig?: string;
}

interface ReportHandlingOptions {
  source?: ReportIndexSource;
  /** Catch-up or retry already claimed this report. */
  preClaimed?: boolean;
  sideEffects?: boolean;
  retry?: boolean;
}

export type { AutoHideConfig, AutoHideTier } from '../../shared/autohide';

type StoredAutoHideTier = Omit<AutoHideTier, 'kind'> & { kind?: string };
type StoredAutoHideConfig = Omit<AutoHideConfig, 'tiers'> & { tiers: StoredAutoHideTier[] };

const DEFAULT_IMMEDIATE_CATEGORIES = ['sexual_minors', 'csam', 'NS-csam'];
const DEFAULT_THRESHOLD_CATEGORIES = ['NS-sexualContent', 'NS-sexual-content', 'NS-violence', 'NS-extremism'];

// Reconnection settings
const INITIAL_RECONNECT_DELAY_MS = 1000;
const MAX_RECONNECT_DELAY_MS = 60000;
type LiveReceipt = {
  firstSeenAt: number;
  processedAt: number | null;
  ageDeferred?: boolean;
  unstarted?: boolean;
  alerted?: boolean;
};
const GAP_PREFIX = 'today-index-gap:';
const RECONNECT_BACKOFF_MULTIPLIER = 2;

// Alarm interval for connection health checks
const HEALTH_CHECK_INTERVAL_MS = 30000;

// How long the live REQ may go without EOSE before its socket is dropped.
// Funnelcake ends every REQ with EOSE, CLOSED or a dropped socket within about
// 35 s, so this never fires against a healthy relay.
const LIVE_EOSE_TIMEOUT_MS = 60000;

/** DO storage key: unix seconds of the last /stop, so catch-up can tell a deliberate stop from an outage. */
const DELIBERATE_STOP_KEY = 'report-watcher-deliberate-stop';
/**
 * DO storage key: unix seconds of the /start after that stop, until a connect
 * consumes both. The stopped period ends here: time from the start to the
 * connect is an outage, not more stopped time.
 */
const START_AFTER_STOP_KEY = 'report-watcher-start-after-stop';

/** Report ids claimed by the live path or catch-up, kept in insertion order up to this many. */
export const CLAIMED_REPORT_IDS_CAP = 5000;

/** Thrown from the replay's ingest when the watcher stopped mid-replay. */
class ReplayStopped extends Error {}

const IDLE_CATCHUP: CatchUpSummary = { ran: false, found: 0, handled: 0, autoHidden: 0, complete: false };

/**
 * ReportWatcher Durable Object
 *
 * Maintains a persistent WebSocket connection to the relay and subscribes
 * to kind 1984 (NIP-56 content reports). When a report with a trusted
 * category (e.g., sexual_minors) is received, it automatically hides
 * the content using NIP-86 banevent RPC.
 */
export class ReportWatcher implements DurableObject {
  private state: DurableObjectState;
  private env: ReportWatcherEnv;

  // Persisted across restarts (watcherState in storage): running, deliberatelyStoppedAt,
  // eventsProcessed, eventsAutoHidden.
  private running: boolean = false;
  private deliberatelyStoppedAt: number | null = null;
  private eventsProcessed: number = 0;
  private eventsAutoHidden: number = 0;

  // Runtime state (not persisted across restarts)
  private schemaReady: boolean = false;
  private ws: WebSocket | null = null;
  // Ephemeral generation for the two ends of a scheduled inventory read.
  private intakeGeneration: string | null = null;
  private readonly unpersistedIndexGaps = new Map<string, LiveReceipt>();
  // True once the catch-up window for this connection is saved. Until then the
  // health alarm must not stamp watcher_last_alive_at: a stamp taken before the
  // window is saved would hide the gap from the next restart.
  private catchUpPlannedForConnection = false;
  // True once this connection's live subscription has reached EOSE. Until then
  // the relay has not acknowledged the REQ, so the socket may be receiving
  // nothing and the health alarm must not stamp watcher_last_alive_at either.
  private liveSubscriptionAcked = false;
  // Closes the socket if its live REQ never reaches EOSE (see armEoseWatchdog).
  private eoseWatchdog: ReturnType<typeof setTimeout> | null = null;
  // A plan is running (from the connect, or a retry from the alarm).
  private catchUpPlanInFlight = false;
  // Every report id the live path or catch-up has taken in this instance, so a
  // report found both ways is handled once. In memory only: after a restart,
  // report_arrivals and report_index carry the same guarantee.
  private claimedReportIds = new Map<string, 'handler' | 'retry' | 'needs-stamp'>();
  // Reports whose handler is running right now, by id, counted so a second
  // delivery of the same id cannot clear the first one's mark. The retry skips
  // these; a claim alone only says the id was taken once, not that its
  // handling is still going.
  private inFlightReportIds = new Map<string, number>();
  // One catch-up pass at a time: the connect and the cron can both ask.
  private catchUpInFlight: Promise<CatchUpSummary> | null = null;
  // While a catch-up pass runs: report ids that took an automated hide action
  // (a legacy hide or a quarantine hide trigger), so the pass counts exactly
  // its own auto actions for the burst alert. Null outside a pass.
  private autoActionedReportIds: Set<string> | null = null;
  // Set for the duration of a catch-up pass so every D1 query executed during
  // report handling counts against the per-invocation catch-up D1 budget.
  private catchUpDb: D1Database | null = null;
  private connectedAt: number | null = null;
  private lastEventAt: number | null = null;
  private reconnectAttempts: number = 0;
  private reconnectDelay: number = INITIAL_RECONNECT_DELAY_MS;
  private subscriptionId: string = 'auto-hide-reports';
  private autoHideConfig: AutoHideConfig | null = null;
  private pendingAgeReviewPubkeys = new Set<string>();
  private sexualEngine?: SexualQuarantine;
  private pendingLegacySexualReports = new Map<string, Promise<void>>();

  constructor(state: DurableObjectState, env: ReportWatcherEnv) {
    this.state = state;
    this.env = env;

    // Restore persisted state on construction
    this.state.blockConcurrencyWhile(async () => {
      if (this.env.SEXUAL_QUARANTINE_ENABLED === 'true') await this.state.storage.put('sexual-quarantine-activated', true);
      const stored = await this.state.storage.get<{
        running: boolean;
        eventsProcessed: number;
        eventsAutoHidden: number;
        deliberatelyStoppedAt?: number | null;
      }>('watcherState');

      if (stored) {
        this.running = stored.running;
        this.deliberatelyStoppedAt = stored.deliberatelyStoppedAt ?? null;
        this.eventsProcessed = stored.eventsProcessed;
        this.eventsAutoHidden = stored.eventsAutoHidden || 0;
        // State saved before the marker existed has no field at all (undefined,
        // not null). That build wrote watcherState only from /start, /stop and
        // after an auto-hide, so running:false there is a deliberate stop. The
        // original stop time is unknown, so stamp the load time and persist it
        // (after the counters are restored, so they are not zeroed); otherwise
        // the health check's /recover would restart it on upgrade.
        if (stored.running === false && stored.deliberatelyStoppedAt === undefined) {
          this.deliberatelyStoppedAt = Date.now();
          await this.persistState();
        }

        if (this.running) {
          console.log('[ReportWatcher] Restoring connection after restart');
          this.connectToRelay();
        }
      }

      // Load or seed auto-hide config.
      // Older stored configs predate tier.kind and need to be normalized forward.
      const storedConfig = await this.state.storage.get<StoredAutoHideConfig>('autoHideConfig') ?? null;
      if (!storedConfig) {
        this.autoHideConfig = this.buildDefaultConfig();
        await this.state.storage.put('autoHideConfig', this.autoHideConfig);
        console.log('[ReportWatcher] Seeded default auto-hide config');
      } else {
        const { config, changed } = this.normalizeStoredConfig(storedConfig);
        this.autoHideConfig = config;
        if (changed) {
          await this.state.storage.put('autoHideConfig', config);
          console.log('[ReportWatcher] Migrated stored auto-hide config');
        }
      }

      await this.ensureSexualRecoveryAlarm();
    });
  }

  /**
   * Handle HTTP requests to the Durable Object
   */
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (path === '/start' && request.method === 'POST') {
        return this.handleStart();
      }

      if (path === '/stop' && request.method === 'POST') {
        return this.handleStop();
      }

      if (path === '/recover' && request.method === 'POST') {
        return this.handleRecover();
      }

      if (path === '/status' && request.method === 'GET') {
        return this.handleStatus();
      }

      // Only the Worker's scheduled handler calls this through the DO binding.
      // Its public report-watcher proxy refuses the /internal/ namespace.
      if (path === '/internal/sexual-quarantine-maintenance' && request.method === 'POST') {
        await this.ensureSexualRecoveryAlarm();
        const quarantine = await this.sexualQuarantine().reviewSummary().catch(() => null);
        return Response.json({ success: true, status: this.getStatus(), quarantine });
      }

      // Same caller and the same refusal as above: the cron resumes pending
      // restart catch-up windows here.
      if (path === '/internal/report-catchup' && request.method === 'POST') {
        // An empty list of windows can also mean this connection has not
        // saved its plan yet. Require the same acknowledged, planned socket
        // on both sides of the pass before Today can rely on its result.
        const socket = this.readyIntakeSocket();
        const summary = await this.runCatchUp();
        const covered = summary.complete && await this.indexGapsReconciled().catch(() => false);
        const intakeReady = !!socket && socket === this.readyIntakeSocket() && covered;
        return Response.json({ ...summary, intakeReady, status: this.getStatus(),
          generation: intakeReady ? this.intakeGeneration : null });
      }

      if (path === '/internal/report-coverage' && request.method === 'GET') {
        const covered = await this.indexGapsReconciled().catch(() => false);
        return Response.json({ status: this.getStatus(),
          generation: covered && this.readyIntakeSocket() ? this.intakeGeneration : null });
      }

      if (path === '/config' && request.method === 'GET') {
        return this.handleGetConfig();
      }

      if (path === '/config' && request.method === 'PUT') {
        return this.handlePutConfig(request);
      }

      if (path === '/event-visibility' && request.method === 'POST') {
        return this.handleEventVisibility(request);
      }

      if (path === '/sexual-quarantine' || path.startsWith('/sexual-quarantine/')) {
        return this.handleSexualQuarantine(request, path);
      }

      return new Response(JSON.stringify({ error: 'Not found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    } catch (error) {
      console.error('[ReportWatcher] Error handling request:', error);
      return new Response(JSON.stringify({
        error: error instanceof Error ? error.message : 'Unknown error'
      }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }
  }

  /**
   * Start watching for reports
   */
  private async handleStart(): Promise<Response> {
    if (this.running) {
      return new Response(JSON.stringify({
        success: true,
        message: 'Already running',
        status: this.getStatus(),
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    this.running = true;
    this.deliberatelyStoppedAt = null;

    // Persist state
    await this.persistState();

    // The end of the stopped period an unconsumed stop marker opened. Before
    // the connect, so its plan reads it. Non-critical: without it the period
    // ends at the connect, as it did before.
    try {
      await this.state.storage.transaction(async (tx) => {
        // Running is checked after the read: a /stop can land during it.
        if (await tx.get<number>(DELIBERATE_STOP_KEY) !== undefined && this.running) {
          await tx.put(START_AFTER_STOP_KEY, Math.floor(Date.now() / 1000));
        }
      });
    } catch (error) {
      console.error('[ReportWatcher] Failed to record the start after a deliberate stop:', error);
    }
    // A /stop can land during any await above. It wins: no socket, no alarm
    // (and the transaction above wrote no start time).
    if (!this.running) return this.stoppedWhileStarting();

    // Start WebSocket connection
    this.connectToRelay();

    // Schedule health check alarm
    await this.scheduleHealthCheck();

    console.log('[ReportWatcher] Started');

    return new Response(JSON.stringify({
      success: true,
      message: 'Started',
      status: this.getStatus(),
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  private stoppedWhileStarting(): Response {
    console.log('[ReportWatcher] Stopped while starting; start abandoned');
    return new Response(JSON.stringify({
      success: true,
      message: 'Stopped while starting',
      status: this.getStatus(),
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  /**
   * Health check nudge: like /start, except it never overrides a deliberate
   * stop. The marker is read here, inside the DO, so the caller does not need
   * to have read /status successfully first (a timeout or 5xx on /status must
   * not be able to undo a stop). /start stays the explicit way to resume.
   */
  private async handleRecover(): Promise<Response> {
    if (!this.running && this.deliberatelyStoppedAt !== null) {
      return new Response(JSON.stringify({
        success: true,
        message: `Deliberately stopped since ${new Date(this.deliberatelyStoppedAt).toISOString()}; not restarting (POST /start to resume)`,
        status: this.getStatus(),
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return this.handleStart();
  }

  /**
   * Stop watching for reports
   */
  private async handleStop(): Promise<Response> {
    if (!this.running) {
      // Stopping an already-stopped watcher is still a deliberate stop (e.g. it
      // was never started), but keep the original time if one is recorded.
      if (this.deliberatelyStoppedAt === null) {
        this.deliberatelyStoppedAt = Date.now();
        await this.persistState();
      }
      return new Response(JSON.stringify({
        success: true,
        message: 'Already stopped',
        status: this.getStatus(),
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    this.running = false;
    this.deliberatelyStoppedAt = Date.now();
    this.disconnect();

    // A deliberate stop is not an outage: the next start reads this marker so
    // catch-up does not treat the stopped interval as a gap to replay.
    // Non-critical: if the write fails, /stop still completes. A missing marker
    // makes catch-up treat the gap as an outage, so auto-hide and age review
    // run on it: the miss-nothing default, not the stop-respecting one.
    // An earlier marker that no connect has consumed (a start that never
    // reached the relay) is closed off at that start: its stopped period is
    // saved (to the clock margin after the start, as a connect would save it),
    // and this stop opens a new one. The time between was an outage.
    const merged: StoppedPeriod[] = [];
    try {
      await this.state.storage.transaction(async (tx) => {
        const nowSec = Math.floor(Date.now() / 1000);
        const stopMarker = await tx.get<number>(DELIBERATE_STOP_KEY);
        const startedAt = await tx.get<number>(START_AFTER_STOP_KEY);
        if (stopMarker !== undefined && startedAt !== undefined) {
          const periods = (await tx.get<StoppedPeriod[]>(CATCHUP_STOPPED_PERIODS_KEY)) ?? [];
          const windows = (await tx.get<CatchUpWindow[]>(CATCHUP_WINDOWS_KEY)) ?? [];
          // No heartbeat read here (D1 on /stop), so only the cap prunes; the
          // next connect and pass prune by the heartbeat.
          await tx.put(CATCHUP_STOPPED_PERIODS_KEY, addStoppedPeriod(periods, stopPeriodFor(stopMarker, startedAt, nowSec), windows, -Infinity, m => merged.push(m)));
        }
        if (stopMarker === undefined || startedAt !== undefined) await tx.put(DELIBERATE_STOP_KEY, nowSec);
        await tx.delete(START_AFTER_STOP_KEY);
      });
    } catch (error) {
      merged.length = 0;
      console.error('[ReportWatcher] Failed to record deliberate-stop marker:', error);
    }
    for (const m of merged) await sendReportIndexAlert(this.env, stoppedPeriodMergeAlertText(m));

    // Persist state
    await this.persistState();

    console.log('[ReportWatcher] Stopped');

    return new Response(JSON.stringify({
      success: true,
      message: 'Stopped',
      status: this.getStatus(),
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  /**
   * Get current status
   */
  private handleStatus(): Response {
    return new Response(JSON.stringify({
      success: true,
      status: this.getStatus(),
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  private handleGetConfig(): Response {
    return new Response(JSON.stringify({
      success: true,
      config: this.autoHideConfig,
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  private async handlePutConfig(request: Request): Promise<Response> {
    let config: AutoHideConfig;
    try {
      config = await request.json() as AutoHideConfig;
    } catch {
      return new Response(JSON.stringify({ success: false, error: 'Invalid JSON body' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const validationError = this.validateConfig(config);
    if (validationError) {
      return new Response(JSON.stringify({ success: false, error: validationError }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    this.autoHideConfig = config;
    await this.state.storage.put('autoHideConfig', config);
    console.log('[ReportWatcher] Auto-hide config updated');

    return new Response(JSON.stringify({
      success: true,
      config: this.autoHideConfig,
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  private async handleEventVisibility(request: Request): Promise<Response> {
    let operation: EventVisibilityOperation;
    try {
      operation = await request.json<EventVisibilityOperation>();
    } catch {
      return Response.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
    }

    if (
      !isLowerHex64(operation.eventId)
      || !['hide', 'allow', 'review', 'confirm'].includes(operation.relayAction)
      || (operation.reason !== undefined && typeof operation.reason !== 'string')
      || (operation.humanAction !== undefined && typeof operation.humanAction !== 'string')
      || (operation.moderatorPubkey !== undefined && !isLowerHex64(operation.moderatorPubkey))
      || (operation.reportId !== undefined && !isLowerHex64(operation.reportId))
      || (operation.reporterPubkey !== undefined && !isLowerHex64(operation.reporterPubkey))
      || (operation.relayAction === 'review' && !operation.humanAction)
    ) {
      return Response.json({ success: false, error: 'Invalid event visibility operation' }, { status: 400 });
    }

    const result = await this.state.blockConcurrencyWhile(async (): Promise<EventVisibilityResult> => {
      try {
        if (this.env.DB && !this.schemaReady) {
          await ensureSchema(this.env.DB);
          this.schemaReady = true;
        }

        // Reports may have been loaded before this case's current revision.
        // Only the versioned case view can decide this stream's holds. Once its
        // scoped release is complete, Allow remains a separate base-ban action.
        const sexual = this.sexualQuarantine();
        const existingCase = await sexual.get(operation.eventId);
        if (existingCase && existingCase.state !== 'out_of_scope' && ['allow', 'review', 'confirm'].includes(operation.relayAction)) {
          if (!existingCase.actor || existingCase.goal !== 'restore' || !existingCase.decisionRecordedAt
            || !['restored', 'restored_restricted'].includes(existingCase.state)) {
            return { success: false, conflict: true,
              error: `Review the current revision and provide a reason at /sexual-quarantine/${operation.eventId}` };
          }
        }

        let relayFailure: EventVisibilityResult | undefined;
        if (operation.relayAction === 'confirm') {
          if (!this.env.DB) return { success: false, recorded: false, error: 'Moderation database is not configured' };
          const visibilityKey = this.visibilityStorageKey(operation.eventId);
          const visibility = await this.state.storage.get<string>(visibilityKey) || '';
          if (['allow', 'raw-allow'].includes(visibility)) {
            return { success: false, recorded: false, conflict: true, error: 'Auto-hide is no longer active' };
          }
          if ([UNRESOLVED_AUTO_HIDE_VISIBILITY, UNRESOLVED_HUMAN_HIDE_VISIBILITY].includes(visibility)) {
            const humanRestore = await this.hasHumanRestore(operation.eventId);
            if (humanRestore === null) {
              return { success: false, recorded: false, error: 'Human restore state is unavailable' };
            }
            if (humanRestore) {
              return { success: false, recorded: false, conflict: true, error: 'Auto-hide is no longer active' };
            }
            const recorded = await this.recordAutoHideHumanDecision(operation, AUTO_HIDE_ACTION.confirmed);
            if (recorded) await this.state.storage.delete(visibilityKey);
            return recorded
              ? { success: true, recorded: true }
              : { success: false, recorded: false, error: 'Failed to record auto-hide confirmation' };
          }
          if (!await canConfirmAutoHide(this.env.DB, operation.eventId)) {
            return { success: false, recorded: false, conflict: true, error: 'Auto-hide is no longer active' };
          }
          const recorded = await this.recordAutoHideHumanDecision(operation, AUTO_HIDE_ACTION.confirmed);
          if (!recorded) return { success: false, recorded: false, error: 'Failed to record auto-hide confirmation' };
          return { success: true, recorded: true };
        } else if (operation.relayAction === 'review' && operation.humanAction !== 'reviewed') {
          let shouldRestoreAutoHide = false;
          const visibilityKey = this.visibilityStorageKey(operation.eventId);
          const visibility = await this.state.storage.get<string>(visibilityKey);
          if (visibility === UNRESOLVED_AUTO_HIDE_VISIBILITY) {
            shouldRestoreAutoHide = true;
          } else if (!['hide', UNRESOLVED_HUMAN_HIDE_VISIBILITY].includes(visibility || '') && this.env.DB) {
            try {
              shouldRestoreAutoHide = await hasActiveAutoHide(this.env.DB, operation.eventId);
            } catch (error) {
              relayFailure = {
                success: false,
                error: error instanceof Error ? error.message : 'Failed to read auto-hide state',
              };
            }
          }
          if (shouldRestoreAutoHide) {
            const previousVisibility = visibility;
            await this.state.storage.put(visibilityKey, 'allow');
            const relayResult = await callNip86Rpc('allowevent', [operation.eventId], this.env);
            if (relayResult.success) {
              const recorded = await this.recordAutoHideHumanDecision(
                operation,
                AUTO_HIDE_ACTION.restored,
                AUTO_HIDE_ACTION.restored,
              );
              if (recorded) await this.state.storage.delete(visibilityKey);
              return recorded
                ? { success: true, recorded: true }
                : { success: false, recorded: false, error: 'Content was restored but its review state was not recorded' };
            } else {
              if (previousVisibility === undefined) await this.state.storage.delete(visibilityKey);
              else await this.state.storage.put(visibilityKey, previousVisibility);
              relayFailure = relayResult;
            }
          }
        } else if (operation.relayAction === 'hide' || operation.relayAction === 'allow') {
          const visibilityKey = this.visibilityStorageKey(operation.eventId);
          const previousVisibility = await this.state.storage.get<string>(visibilityKey);
          let recordsAutoHideRestore = false;
          if (operation.relayAction === 'allow' && operation.humanAction !== undefined && this.env.DB) {
            try {
              const state = await getAutoHideState(this.env.DB, operation.eventId);
              recordsAutoHideRestore = state?.auto_hide_action === AUTO_HIDE_ACTION.hidden
                ? state.last_human_action === null
                : state?.auto_hide_action === AUTO_HIDE_ACTION.unresolved
                  || state?.auto_hide_action === AUTO_HIDE_ACTION.restoreFailed;
            } catch (error) {
              relayFailure = {
                success: false,
                error: error instanceof Error ? error.message : 'Failed to read auto-hide state',
              };
            }
          }
          // Only a human restore is authoritative over an admitted auto-hide. Raw
          // allowevent RPCs still serialize here, but must not leave a tombstone that
          // suppresses future report-driven enforcement.
          if (operation.relayAction === 'allow') {
            if (operation.humanAction !== undefined) {
              await this.state.storage.put(visibilityKey, 'allow');
            } else if (previousVisibility !== 'allow') {
              await this.state.storage.put(visibilityKey, 'raw-allow');
            }
          }
          const relayResult = operation.relayAction === 'hide'
            ? await callNip86Rpc('banevent', [operation.eventId, operation.reason || 'Hidden by moderator'], this.env)
            : await callNip86Rpc('allowevent', [operation.eventId], this.env);
          if (!relayResult.success) {
            if (previousVisibility === undefined) await this.state.storage.delete(visibilityKey);
            else await this.state.storage.put(visibilityKey, previousVisibility);
            return relayResult;
          }
          if (recordsAutoHideRestore) {
            const recorded = await this.recordAutoHideHumanDecision(
              operation,
              AUTO_HIDE_ACTION.restored,
              AUTO_HIDE_ACTION.restored,
            );
            if (recorded) await this.state.storage.delete(visibilityKey);
            return recorded
              ? { success: true, recorded: true }
              : { success: false, recorded: false, error: 'Content was restored but its review state was not recorded' };
          }
        }

        if (operation.humanAction === undefined) return { success: true };
        if (!this.env.DB) {
          if (operation.relayAction === 'hide') {
            await this.state.storage.put(this.visibilityStorageKey(operation.eventId), 'hide');
          }
          return { success: true, recorded: false };
        }

        try {
          const recorded = operation.relayAction === 'review'
            ? await markHumanReviewed(this.env.DB, 'event', operation.eventId)
            : await markHumanAction(this.env.DB, 'event', operation.eventId, operation.humanAction);
          if (recorded && ['allow', 'hide'].includes(operation.relayAction)) {
            await this.state.storage.delete(this.visibilityStorageKey(operation.eventId));
          } else if (!recorded && operation.relayAction === 'hide') {
            await this.state.storage.put(this.visibilityStorageKey(operation.eventId), 'hide');
          }
          return relayFailure
            ? { ...relayFailure, recorded }
            : { success: true, recorded };
        } catch (error) {
          console.error('[ReportWatcher] Event visibility mark failed:', error);
          if (operation.relayAction === 'hide') {
            await this.state.storage.put(this.visibilityStorageKey(operation.eventId), 'hide');
          }
          return { success: true, recorded: false };
        }
      } catch (error) {
        console.error('[ReportWatcher] Event visibility operation failed:', error);
        return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
      }
    });

    return Response.json(result, { status: result.success ? 200 : result.conflict ? 409 : 502 });
  }

  private validateConfig(config: AutoHideConfig): string | null {
    if (!config || typeof config.enabled !== 'boolean') {
      return 'Missing or invalid "enabled" field';
    }
    if (!Array.isArray(config.trustedClients)) {
      return 'Missing or invalid "trustedClients" field';
    }
    if (!Array.isArray(config.tiers) || config.tiers.length === 0) {
      return 'Must have at least one tier';
    }

    const allCategories = new Set<string>();
    for (const tier of config.tiers) {
      if (!tier.name || typeof tier.name !== 'string') {
        return 'Each tier must have a name';
      }
      if (!Array.isArray(tier.categories)) {
        return `Tier "${tier.name}": categories must be an array`;
      }
      if (typeof tier.threshold !== 'number' || tier.threshold < 1) {
        return `Tier "${tier.name}": threshold must be >= 1`;
      }
      if (!AUTO_HIDE_TIER_KINDS.includes(tier.kind)) {
        return `Tier "${tier.name}": kind must be "immediate" or "threshold"`;
      }
      if (isImmediateAutoHideTier(tier) && tier.threshold !== 1) {
        return `Tier "${tier.name}": immediate tier threshold must be exactly 1`;
      }
      if (isThresholdAutoHideTier(tier) && tier.threshold < 2) {
        return `Tier "${tier.name}": threshold tier minimum is 2`;
      }

      for (const cat of tier.categories) {
        if (allCategories.has(cat)) {
          return `Category "${cat}" appears in multiple tiers (duplicate not allowed)`;
        }
        allCategories.add(cat);
      }
    }

    if (config.trustedClients.length === 0 && config.tiers.some(t => t.requireTrustedClient)) {
      return 'At least one trusted client required when a tier has requireTrustedClient enabled';
    }

    return null;
  }

  private buildDefaultConfig(): AutoHideConfig {
    return {
      enabled: this.env.AUTO_HIDE_ENABLED === 'true',
      trustedClients: (this.env.TRUSTED_CLIENTS || 'diVine,divine-web,divine-mobile').split(','),
      tiers: [
        {
          kind: 'immediate',
          name: 'Immediate',
          categories: [...DEFAULT_IMMEDIATE_CATEGORIES],
          threshold: 1,
          requireTrustedClient: true,
        },
        {
          kind: 'threshold',
          name: 'Threshold',
          categories: [...DEFAULT_THRESHOLD_CATEGORIES],
          threshold: 2,
          requireTrustedClient: false,
        },
      ],
    };
  }

  private normalizeStoredConfig(config: StoredAutoHideConfig): { config: AutoHideConfig; changed: boolean } {
    let changed = false;

    const tiers = config.tiers.map((tier) => {
      if (AUTO_HIDE_TIER_KINDS.includes(tier.kind as AutoHideTier['kind'])) {
        return tier as AutoHideTier;
      }

      changed = true;
      return {
        ...tier,
        kind: tier.threshold <= 1 ? 'immediate' : 'threshold',
      } satisfies AutoHideTier;
    });

    return {
      config: {
        ...config,
        tiers,
      },
      changed,
    };
  }

  // Both the heartbeat and the inventory depend on this connection.
  private readyIntakeSocket(): WebSocket | null {
    return this.running && this.catchUpPlannedForConnection && this.liveSubscriptionAcked
      && this.ws?.readyState === WebSocket.OPEN ? this.ws : null;
  }

  private getStatus(): ReportWatcherStatus {
    return {
      running: this.running,
      connected: this.ws !== null && this.ws.readyState === WebSocket.OPEN,
      connectedAt: this.connectedAt,
      lastEventAt: this.lastEventAt,
      eventsProcessed: this.eventsProcessed,
      eventsAutoHidden: this.eventsAutoHidden,
      autoHideEnabled: this.autoHideConfig?.enabled ?? false,
      reconnectAttempts: this.reconnectAttempts,
      deliberatelyStoppedAt: this.deliberatelyStoppedAt,
    };
  }

  /**
   * Persist state to storage
   */
  private async persistState(): Promise<void> {
    await this.state.storage.put('watcherState', {
      running: this.running,
      eventsProcessed: this.eventsProcessed,
      eventsAutoHidden: this.eventsAutoHidden,
      deliberatelyStoppedAt: this.deliberatelyStoppedAt,
    });
  }

  /**
   * Connect to relay WebSocket
   */
  private connectToRelay(): void {
    if (this.ws) {
      this.disconnect();
    }
    this.catchUpPlannedForConnection = false;
    this.liveSubscriptionAcked = false;

    const relayUrl = this.env.RELAY_URL;
    console.log(`[ReportWatcher] Connecting to ${relayUrl}`);

    try {
      const socket = new WebSocket(relayUrl);
      this.ws = socket;
      this.intakeGeneration = crypto.randomUUID();

      this.ws.addEventListener('open', () => {
        // A replaced or orphaned socket's late open must not subscribe, arm a
        // watchdog or plan catch-up: only the tracked socket of a running
        // watcher does.
        if (!this.running || this.ws !== socket) return;
        console.log('[ReportWatcher] WebSocket connected');
        this.connectedAt = Date.now();
        // The backoff is reset on the live subscription's EOSE, not here: a
        // relay that opens the socket and then answers the REQ with CLOSED
        // (rate limit, auth required, a failing stored query) would otherwise
        // be reconnected every second, each time with a catch-up plan and pass.

        // Subscribe to kind 1984 reports
        // Using limit: 0 to only get new events (not historical)
        const subscription = JSON.stringify([
          'REQ',
          this.subscriptionId,
          { kinds: [1984], limit: 0 }
        ]);
        // Armed before the send: if the send throws, the watchdog still drops
        // this socket, which would otherwise sit open with no live REQ.
        this.armEoseWatchdog(socket);
        try {
          socket.send(subscription);
        } catch (error) {
          console.error('[ReportWatcher] Failed to send the live REQ; the EOSE watchdog will drop the socket:', error);
          return;
        }
        console.log('[ReportWatcher] Subscribed to kind 1984 reports');

        // After the live REQ, so nothing filed from here on is missed: plan the
        // gap since the last heartbeat, then walk it in the background. The
        // claim keeps a report seen both ways to one handling.
        this.state.waitUntil(this.planAndRunCatchUp(socket));
      });

      this.ws.addEventListener('message', (event) => {
        // Only the tracked socket of a running watcher is listened to. A
        // replaced or orphaned socket (after a reconnect or a /stop) can still
        // deliver, and handling that would run auto-hide and age review on a
        // stopped watcher, or act twice.
        if (!this.running || this.ws !== socket) return;
        const work = this.handleMessage(event.data as string, socket).catch(error => {
          console.error('[ReportWatcher] Message handler failed:', error);
        });
        this.state.waitUntil(work);
      });

      this.ws.addEventListener('close', (event) => {
        console.log(`[ReportWatcher] WebSocket closed: ${event.code} ${event.reason}`);
        // A replaced socket's late close must not drop the socket that
        // replaced it or schedule a second reconnect.
        if (this.ws !== socket) return;
        this.ws = null;
        this.connectedAt = null;
        this.clearEoseWatchdog();

        // Reconnect if still supposed to be running
        if (this.running) {
          this.scheduleReconnect();
        }
      });

      this.ws.addEventListener('error', (error) => {
        console.error('[ReportWatcher] WebSocket error:', error);
        // The close event will fire after this, triggering reconnection
      });
    } catch (error) {
      console.error('[ReportWatcher] Failed to create WebSocket:', error);
      if (this.running) {
        this.scheduleReconnect();
      }
    }
  }

  /**
   * Saves this connection's catch-up windows, then runs a pass.
   *
   * D1 (schema, heartbeat) is read before blockConcurrencyWhile: a slow D1
   * there could hold the gate past 30 s, which resets the object. Reading the
   * heartbeat outside the gate is safe: only this connection's plan can make
   * the alarm stamp it, and that has not happened yet. The pending list and
   * the stop marker are read and written inside the gate, so nothing else
   * touches them between the read and the write. Every failure inside the
   * callback is caught there (a throw resets the object). A failed plan leaves
   * catchUpPlannedForConnection false, so the heartbeat stays where it was;
   * the health alarm retries the plan while the socket stays open, and the
   * next connection plans the same gap otherwise.
   */
  private async planAndRunCatchUp(socket: WebSocket): Promise<void> {
    const db = this.env.DB;
    // One plan at a time (the connect, or an alarm retry). The flag covers only
    // the plan, not the pass after it, so a reconnect during a long pass still
    // plans its own gap.
    if (!db || this.catchUpPlanInFlight) return;
    this.catchUpPlanInFlight = true;
    let planned = false;
    try {
      planned = await this.planCatchUp(db, socket);
    } finally {
      this.catchUpPlanInFlight = false;
    }
    if (planned) await this.runCatchUp();
  }

  /** Saves this connection's windows; true once they are saved. Never throws. */
  private async planCatchUp(db: D1Database, socket: WebSocket): Promise<boolean> {
    // A newer connection replaced this one; it plans for itself.
    if (this.ws !== socket) return false;
    let lastAliveAt: number | undefined;
    try {
      if (!this.schemaReady) {
        await ensureSchema(db);
        this.schemaReady = true;
      }
      lastAliveAt = (await readMeta(db)).watcher_last_alive_at;
    } catch (error) {
      console.error('[ReportWatcher] Failed to read the heartbeat for restart catch-up; plan retried by the health alarm:', error);
      return false;
    }
    let merged: StoppedPeriod[] = [];
    const planned = await this.state.blockConcurrencyWhile(async () => {
      if (this.ws !== socket) return false;
      try {
        // One transaction for the marker, the windows and the periods: a
        // running pass read-modify-writes the same keys (its cursor saves and
        // its end-of-pass prune), and the marker is consumed exactly when what
        // it describes is saved.
        merged = await this.state.storage.transaction(async (tx) => {
          const mergedHere: StoppedPeriod[] = [];
          const stopMarker = await tx.get<number>(DELIBERATE_STOP_KEY);
          const startedAt = await tx.get<number>(START_AFTER_STOP_KEY);
          const nowSec = Math.floor(Date.now() / 1000);
          const fresh = planCatchUpWindow(lastAliveAt, nowSec);
          let windows = (await tx.get<CatchUpWindow[]>(CATCHUP_WINDOWS_KEY)) ?? [];
          const periods = (await tx.get<StoppedPeriod[]>(CATCHUP_STOPPED_PERIODS_KEY)) ?? [];
          if (fresh.length > 0) {
            for (const window of fresh) {
              const added = addPendingWindow(windows, window);
              windows = added.windows;
              if (added.merged) console.warn('[ReportWatcher] Catch-up windows over the cap; merged the two oldest');
            }
            await tx.put(CATCHUP_WINDOWS_KEY, windows);
          }
          if (stopMarker !== undefined) {
            // The stopped period is kept apart from the windows, so catch-up
            // runs no handler on a report created in it whichever window finds
            // it (see runPendingCatchUp). From the stop to the /start plus the
            // clock margin after it (stopPeriodFor); without a recorded start,
            // anchored at this connect.
            const reachFloor = Math.min(stoppedPeriodReachFloor(lastAliveAt, nowSec), await this.otherReachFloor(tx, nowSec));
            const kept = addStoppedPeriod(periods, stopPeriodFor(stopMarker, startedAt, nowSec), windows, reachFloor, m => mergedHere.push(m));
            await tx.put(CATCHUP_STOPPED_PERIODS_KEY, kept);
            await tx.delete(DELIBERATE_STOP_KEY);
          }
          await tx.delete(START_AFTER_STOP_KEY);
          return mergedHere;
        });
        this.catchUpPlannedForConnection = true;
        return true;
      } catch (error) {
        merged = [];
        console.error('[ReportWatcher] Failed to plan restart catch-up; heartbeat held for the next connection:', error);
        return false;
      }
    });
    // Outside the concurrency gate, so the webhook never holds it.
    for (const m of merged) await sendReportIndexAlert(this.env, stoppedPeriodMergeAlertText(m));
    return planned;
  }

  /**
   * The stopped periods as they stand: the saved ones, plus a stop that no
   * connect has consumed yet (stopPeriodFor, from its marker and the recorded
   * /start). Catch-up and the adult replay both read this, per report. One
   * transaction, so a plan consuming the marker cannot fall between the reads.
   */
  private async currentStoppedPeriods(): Promise<StoppedPeriod[]> {
    return this.state.storage.transaction(async (tx) => {
      const periods = (await tx.get<StoppedPeriod[]>(CATCHUP_STOPPED_PERIODS_KEY)) ?? [];
      const stopMarker = await tx.get<number>(DELIBERATE_STOP_KEY);
      if (stopMarker === undefined) return periods;
      const startedAt = await tx.get<number>(START_AFTER_STOP_KEY);
      return [...periods, stopPeriodFor(stopMarker, startedAt, Math.floor(Date.now() / 1000))];
    });
  }

  /**
   * How far back the adult replay can still read, else Infinity. Stopped
   * periods are kept from there on, so the replay can still skip them. It
   * counts while the sexual quarantine is active (env flag or the persisted
   * flag), and also while the replay has never run (no open window, no
   * cursor): a first activation reads a day back. Storage only.
   */
  private async otherReachFloor(
    storage: { get<T>(key: string): Promise<T | undefined> },
    nowSec: number,
  ): Promise<number> {
    const active = this.env.SEXUAL_QUARANTINE_ENABLED === 'true' || await storage.get<boolean>('sexual-quarantine-activated');
    const neverRan = await storage.get('sexual-replay-window') === undefined
      && await storage.get('sexual-replay-through') === undefined;
    return active || neverRan ? replayReachFloor(storage, nowSec) : Infinity;
  }

  /** One catch-up pass, unless one is already running or the watcher is stopped. Never throws. */
  private async runCatchUp(): Promise<CatchUpSummary> {
    const db = this.env.DB;
    // Stopped means no automated actions: pending windows wait for the next start.
    if (!db || !this.running || this.catchUpInFlight) return { ...IDLE_CATCHUP };
    const autoActioned = new Set<string>();
    this.autoActionedReportIds = autoActioned;
    const pass = (async (): Promise<CatchUpSummary> => {
      try {
        // Recover completed live handlers before the restart walk checks
        // which reports are new. A failed repair must not block intake.
        await this.repairCompletedReceipts(db).catch(() => {
          console.error('[ReportWatcher] Record-only receipt repair unavailable');
        });
        const summary = await runPendingCatchUp({
          db,
          relayUrl: this.env.RELAY_URL,
          storage: this.state.storage,
          claim: (id) => this.claimReport(id),
          unclaim: (id) => this.unclaimReport(id),
          canBatch: (report, handlerEnabled) => this.canBatchCatchUpReport(report, handlerEnabled),
          handleBatch: async (reports, passDb) => {
            await this.handleReportBatch(reports, passDb);
          },
          handle: async (report, handlerEnabled, passDb) => {
            // A restart can encounter the original before its repair batch,
            // even if the separate exact-id query failed. A completed live
            // handler needs its records only, never another moderation call.
            const receipt = await this.indexGap(report.id);
            if (receipt) {
              await this.recoverOriginal(passDb, report, receipt);
              return false;
            }
            this.catchUpDb = passDb;
            try {
              await this.handleReportEvent(report, {
                source: 'catchup',
                preClaimed: true,
                sideEffects: handlerEnabled,
              });
            } finally {
              this.catchUpDb = null;
            }
            return autoActioned.delete(canonicalHex64(report.id) ?? report.id);
          },
          isRunning: () => this.running,
          stoppedPeriods: () => this.currentStoppedPeriods(),
          otherReachFloor: (nowSec) => this.otherReachFloor(this.state.storage, nowSec),
          alert: (text) => sendReportIndexAlert(this.env, text),
          nowMs: () => Date.now(),
        });
        // Only when this call read no relay pages: a pass can use most of the
        // invocation's D1 budget, and the retry waits for the next cron then.
        if (!summary.ran) await this.retryUnprocessedReports(db);
        return summary;
      } catch (error) {
        console.error('[ReportWatcher] Restart catch-up pass failed:', error);
        return { ...IDLE_CATCHUP };
      } finally {
        this.catchUpInFlight = null;
        this.autoActionedReportIds = null;
      }
    })();
    this.catchUpInFlight = pass;
    return pass;
  }

  /** Records an automated hide action for a report while a catch-up pass is counting. */
  private noteAutoAction(reportId: string): void {
    this.autoActionedReportIds?.add(canonicalHex64(reportId) ?? reportId);
  }

  /** True the first time an id is claimed in this instance. */
  private claimReport(id: string, source: 'handler' | 'retry' = 'handler'): boolean {
    const key = canonicalHex64(id) ?? String(id);
    if (this.claimedReportIds.has(key)) return false;
    this.claimedReportIds.set(key, source);
    if (this.claimedReportIds.size > CLAIMED_REPORT_IDS_CAP) {
      const oldest = this.claimedReportIds.keys().next().value;
      if (oldest !== undefined) this.claimedReportIds.delete(oldest);
    }
    return true;
  }

  /** Releases an in-memory claim taken for a report that was then not handled. */
  private unclaimReport(id: string): void {
    this.claimedReportIds.delete(canonicalHex64(id) ?? String(id));
  }

  private get activeDb(): D1Database | undefined {
    return this.catchUpDb ?? this.env.DB;
  }

  private get quarantineEnv(): SexualQuarantineEnv {
    return new Proxy(this.env, {
      get: (target, prop) => (prop === 'DB' ? this.activeDb : Reflect.get(target, prop)),
    });
  }

  /**
   * Disconnect from relay
   */
  private disconnect(): void {
    this.clearEoseWatchdog();
    const ws = this.ws;
    if (ws) {
      // Untracked before closing, so its close event (sync or late) is
      // ignored by the close listener's identity check.
      this.ws = null;
      this.connectedAt = null;
      // Unsubscribe before closing. Separate try blocks: a send that throws
      // must not leave the socket open.
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(['CLOSE', this.subscriptionId]));
        }
      } catch {
        // Ignore errors during cleanup
      }
      try {
        ws.close();
      } catch {
        // Ignore errors during cleanup
      }
    }
  }

  /**
   * Drops `socket` if its live subscription has not reached EOSE in
   * LIVE_EOSE_TIMEOUT_MS. A relay that accepts the socket but never answers the
   * REQ would otherwise leave the watcher on a subscription that delivers
   * nothing, with no heartbeat to show for it. The watchdog disconnects and
   * schedules the backoff reconnect itself rather than waiting for the close
   * event, which a hung peer may never send; disconnect() untracks the socket
   * first, so a late close event is ignored and cannot schedule a second
   * reconnect. The backoff is not reset (only EOSE resets it), so repeated
   * stalls back off. The reconnect resubscribes and plans the gap. Cleared on
   * EOSE, on close and on disconnect.
   */
  private armEoseWatchdog(socket: WebSocket): void {
    // A replaced socket's late open must not disarm the tracked socket's watchdog.
    if (this.ws !== socket) return;
    this.clearEoseWatchdog();
    this.eoseWatchdog = setTimeout(() => {
      this.eoseWatchdog = null;
      // Only the socket it was armed for, never one that replaced it.
      if (this.ws !== socket) return;
      console.error(`[ReportWatcher] Live subscription had no EOSE after ${LIVE_EOSE_TIMEOUT_MS} ms; dropping the socket to reconnect`);
      // disconnect() catches its own send/close errors.
      this.disconnect();
      if (this.running) this.scheduleReconnect();
    }, LIVE_EOSE_TIMEOUT_MS);
  }

  private clearEoseWatchdog(): void {
    if (this.eoseWatchdog === null) return;
    clearTimeout(this.eoseWatchdog);
    this.eoseWatchdog = null;
  }

  /**
   * Schedule reconnection with exponential backoff
   */
  private scheduleReconnect(): void {
    this.reconnectAttempts++;
    console.log(`[ReportWatcher] Scheduling reconnect in ${this.reconnectDelay}ms (attempt ${this.reconnectAttempts})`);

    // Use alarm for reconnection
    this.state.storage.setAlarm(Date.now() + this.reconnectDelay);

    // Increase delay for next attempt (exponential backoff)
    this.reconnectDelay = Math.min(
      this.reconnectDelay * RECONNECT_BACKOFF_MULTIPLIER,
      MAX_RECONNECT_DELAY_MS
    );
  }

  private async ensureSexualRecoveryAlarm(): Promise<void> {
    // Startup and cron repair a missing alarm even while admission/watching is
    // off. Keep the job check and alarm write atomic, and preserve every
    // existing alarm regardless of whether it is earlier or later.
    await this.state.storage.transaction(async tx => {
      if (await tx.getAlarm() !== null) return;
      const jobs = await tx.list({ prefix: 'sexual-job:', limit: 1 });
      if (jobs.size) await tx.setAlarm(Date.now() + HEALTH_CHECK_INTERVAL_MS);
    });
  }

  /**
   * Schedule health check alarm
   */
  private async scheduleHealthCheck(): Promise<void> {
    // Never postpone an earlier alarm. Every admitted report and case decision
    // calls this, and a steady stream of them must not starve a pending
    // reconnect or recovery pass. Inside alarm() getAlarm() reads null.
    const next = Date.now() + HEALTH_CHECK_INTERVAL_MS;
    const pending = await this.state.storage.getAlarm();
    if (pending === null || pending > next) await this.state.storage.setAlarm(next);
  }

  /**
   * Handle incoming WebSocket message
   */
  private async handleMessage(data: string, socket: WebSocket): Promise<void> {
    try {
      const message = JSON.parse(data) as unknown[];

      if (!Array.isArray(message) || message.length < 2) {
        return;
      }

      const [type, ...rest] = message;

      switch (type) {
        case 'EVENT': {
          const [subId, event] = rest as [string, ReportEvent];
          if (subId === this.subscriptionId && event.kind === 1984) {
            await this.handleReportEvent(event);
          }
          break;
        }

        case 'EOSE': {
          console.log('[ReportWatcher] End of stored events');
          // The live subscription is healthy: only now is the backoff reset,
          // and only now may the health alarm stamp the heartbeat.
          if (rest[0] === this.subscriptionId && this.ws === socket) {
            this.reconnectAttempts = 0;
            this.reconnectDelay = INITIAL_RECONNECT_DELAY_MS;
            this.liveSubscriptionAcked = true;
            this.clearEoseWatchdog();
          }
          break;
        }

        case 'NOTICE': {
          console.log(`[ReportWatcher] Relay notice: ${rest[0]}`);
          break;
        }

        case 'OK': {
          // Event publish confirmation (not expected for subscriptions)
          break;
        }

        case 'CLOSED': {
          const [subId, message] = rest as [string, string];
          console.log(`[ReportWatcher] Subscription closed: ${subId} - ${message}`);
          // The relay ended the live subscription but may keep the socket
          // open. A socket with no subscription receives nothing, yet the
          // alarm would keep stamping the heartbeat on it and hide the dead
          // period from catch-up. Close it: the close handler schedules the
          // backoff reconnect, which resubscribes and plans that gap.
          if (subId === this.subscriptionId) {
            try {
              // The socket that received the CLOSED, never this.ws.
              socket.close(1000, 'live subscription closed by relay');
            } catch (error) {
              console.error('[ReportWatcher] Failed to close socket after its subscription closed:', error);
            }
          }
          break;
        }
      }
    } catch (error) {
      console.error('[ReportWatcher] Failed to parse message:', error);
    }
  }

  /**
   * Handle a kind 1984 report event, marked in flight while it runs.
   */
  private async handleReportEvent(
    event: ReportEvent,
    opts: ReportHandlingOptions = {},
  ): Promise<void> {
    const key = canonicalHex64(event.id) ?? String(event.id);
    this.inFlightReportIds.set(key, (this.inFlightReportIds.get(key) ?? 0) + 1);
    try {
      await this.processReportEvent(event, opts);
    } finally {
      const left = (this.inFlightReportIds.get(key) ?? 1) - 1;
      if (left > 0) this.inFlightReportIds.set(key, left);
      else this.inFlightReportIds.delete(key);
    }
  }

  private async processReportEvent(
    event: ReportEvent,
    opts: ReportHandlingOptions,
  ): Promise<void> {
    const { source = 'live', sideEffects = true, preClaimed = false } = opts;
    // The live path claims before any await, so a report catch-up is handling
    // (or has handled) in this instance is not handled again.
    if (!preClaimed && !this.claimReport(event.id)) {
      console.log('[ReportWatcher] Report already claimed in this instance, skipping');
      return;
    }
    const liveId = source === 'live' && this.env.DB && canonicalHex64(event.id);
    if (liveId && this.env.DB) {
      let receipt: LiveReceipt | undefined;
      try {
        receipt = await this.indexGap(liveId).catch(() => this.indexGap(liveId));
      } catch {
        // Do not let a failed preflight consume the live claim or assume
        // that no earlier handler ran. Recheck in a storage transaction.
        if (verifyEvent(event as NostrEvent)) await this.deferUnstarted(liveId, Math.floor(Date.now() / 1000));
        this.unclaimReport(liveId);
        return;
      }
      if (receipt) {
        await this.recoverOriginal(this.env.DB, event as SignedReport, receipt);
        return;
      }
    }
    this.lastEventAt = Date.now();
    this.eventsProcessed++;

    // Extract report category from tags
    // Support multiple formats used by Divine clients:
    // 1. ["report", "<category>"] - Divine mobile app format (NIP-56)
    // 2. ["l", "NS-<category>", "social.nos.ontology"] - Divine web app format (NIP-32)
    // 3. ["l", "<category>", "MOD"] - Generic NIP-32 MOD namespace
    // 4. ["e", "<id>", "<category>"] or ["p", "<id>", "<category>"] - category in target tag
    // Extract target (e tag for event, p tag for pubkey)
    const targetEventTag = event.tags.find(t => t[0] === 'e');
    const targetPubkeyTag = event.tags.find(t => t[0] === 'p');

    // Get category from first available source
    // Priority: a child-safety category in any of these sources, then
    // report tag > NIP-32 label > e/p tag third element
    const category = reportCategory(event.tags);

    const targetType = targetEventTag ? 'event' : targetPubkeyTag ? 'pubkey' : 'unknown';

    console.log('[ReportWatcher] Report received', { category, targetType });

    // Ids are lowercased once, here, before any lookup, decision or relay call
    // (#315, #313): the relay bans and every D1 table match them exactly, and
    // the reporter's client may spell them in uppercase. A value that is not a
    // 64-character hex id names nothing that can be hidden or reviewed.
    const targetEventId = canonicalHex64(targetEventTag?.[1]);
    if (targetEventTag && !targetEventId) {
      console.log('[ReportWatcher] Report e tag is not a 64-character hex id, skipping auto-hide');
    }

    // Record when this report arrived, and index it: created_at is the reporter's claim and
    // can be backdated, so "reported after the last human handling" (#324)
    // compares this clock. Live by default; catch-up passes its own source, and
    // sideEffects:false makes this write the only thing done. replayAdultReports
    // does not record. A report no path has seen has no row, and a missing row
    // falls back to created_at. A live write failure is non-critical when
    // the fallback receipt is durable. Catch-up rethrows arrival/index
    // write errors so unrecorded reports remain pending for retry. Only a
    // verified event is recorded, since the relay does not vouch for the id.
    const db = this.activeDb;
    // Whether this report has an arrival row to stamp processed at the end. A
    // retry records again; INSERT OR IGNORE keeps the original rows.
    let recorded = false;
    let liveGap: LiveReceipt | undefined;
    if (db) {
      const now = Math.floor(Date.now() / 1000);
      try {
        if (verifyEvent(event as unknown as NostrEvent)) {
          // verifyEvent above only passes a signed event, so sig is present.
          const signed = { ...event, sig: event.sig as string };
          await this.recordVerifiedReports([signed], source, now, db);
          recorded = true;
        }
      } catch (error) {
        console.error('[ReportWatcher] Failed to record report arrival and index row:', error);
        if (source !== 'live') {
          this.eventsProcessed -= 1;
          throw error;
        }
        // A live receipt can fail independently of the socket heartbeat.
        // Preserve timing for record-only repair. A null completion is
        // deliberately ambiguous until the normal handler finishes.
        liveGap = { firstSeenAt: now, processedAt: null };
        if (!await this.saveIndexGap(event.id, liveGap)) {
          // No action until at least one durable store has a receipt.
          await this.deferUnstarted(event.id, now);
          this.unclaimReport(event.id);
          return;
        }
      }
    }

    if (sideEffects) {
      // Finish age review after a recorded ban outcome. An accepted ban
      // belongs to this report even if a moderator later issued a raw allow
      // or its visibility outcome was unresolved.
      // On a lookup failure, leave the retry unstamped for another attempt.
      const recordedHideOutcome = opts.retry && db && targetEventId && await db.prepare(`SELECT 1 FROM moderation_decisions
        WHERE report_id = ? AND target_type = 'event' AND target_id = ? AND action IN (?, ?, ?, ?, ?) LIMIT 1`)
        .bind(event.id, targetEventId, AUTO_HIDE_ACTION.hidden, AUTO_HIDE_ACTION.failed, AUTO_HIDE_ACTION.unresolved,
          AUTO_HIDE_ACTION.restoreFailed, AUTO_HIDE_ACTION.reversed).first();
      const ageReviewDeferred = await this.runReportSideEffects(
        event, category, recordedHideOutcome ? null : targetEventId, targetPubkeyTag, opts.retry === true);
      // Another report was opening this account's case and may not finish (a
      // retry's Keycast lookup can time out). Leave this one unstamped, and
      // claimed as a retry so the retry runs it again rather than skipping it.
      // A claim evicted meanwhile is not put back: that would grow the list
      // past its cap, and the retry already runs an unclaimed report.
      if (ageReviewDeferred) {
        // The hide step has returned. This is a known, retryable intake
        // deferral, distinct from an interruption at an unknown step.
        if (liveGap) await this.saveIndexGap(event.id, { ...liveGap, ageDeferred: true });
        const reportId = canonicalHex64(event.id) ?? event.id;
        if (this.claimedReportIds.has(reportId)) this.claimedReportIds.set(reportId, 'retry');
        return;
      }
    }

    // Processed, whatever the side effects decided: a ban the relay rejected is
    // logged and left to moderators, never retried. Only a report recorded
    // and then never stamped (the listener was evicted in between, or this
    // write failed) is picked up by retryUnprocessedReports. A handler still
    // remembered by this listener only needs its stamp written again.
    // Two exceptions return or throw before here, so they are tried again: a
    // retry whose Keycast lookup timed out (runReportSideEffects), and a report
    // whose age-review intake another report for the account was running.
    if (db && recorded) {
      await this.stampReportProcessed(db, canonicalHex64(event.id) ?? event.id);
    } else if (liveGap) {
      await this.saveIndexGap(event.id, { ...liveGap, processedAt: Math.floor(Date.now() / 1000) });
    }
  }

  private async indexGap(id: string) {
    const pending = this.unpersistedIndexGaps.get(id);
    if (pending?.unstarted) {
      await this.deferUnstarted(id, pending.firstSeenAt);
      if (this.unpersistedIndexGaps.has(id)) throw new Error('Receipt check pending');
    } else if (pending) return pending;
    return this.state.storage.get<LiveReceipt>(GAP_PREFIX + id);
  }

  private async deferUnstarted(id: string, firstSeenAt: number) {
    const pending = { firstSeenAt, processedAt: null, unstarted: true };
    this.unpersistedIndexGaps.set(id, pending);
    try {
      // A previous write may have committed before its response was lost.
      // Never replace a pre-existing or uncertain outcome with a retry.
      await this.state.storage.transaction(async tx => {
        const key = GAP_PREFIX + id;
        if (!await tx.get(key)) await tx.put(key, pending);
      });
      if (this.unpersistedIndexGaps.get(id) === pending) this.unpersistedIndexGaps.delete(id);
    } catch {
      // The health alarm preserves the old heartbeat and retries persistence.
      await sendReportIndexAlert(this.env, 'Live intake storage unavailable. Check the relay directly and reconcile the outage before relying on report counts.');
    }
  }

  private async saveIndexGap(id: string, receipt: LiveReceipt): Promise<boolean> {
    this.unpersistedIndexGaps.set(id, receipt);
    try {
      await this.state.storage.put(GAP_PREFIX + id, receipt);
      if (this.unpersistedIndexGaps.get(id) === receipt) this.unpersistedIndexGaps.delete(id);
      return true;
    } catch {
      console.error('[ReportWatcher] Failed to persist an index gap');
      return false;
    }
  }

  private async stampReportProcessed(db: D1Database, reportId: string): Promise<void> {
    try {
      await markReportProcessed(db, reportId, Math.floor(Date.now() / 1000));
      if (this.claimedReportIds.get(reportId) === 'needs-stamp') this.claimedReportIds.set(reportId, 'handler');
    } catch (error) {
      if (this.claimedReportIds.has(reportId)) this.claimedReportIds.set(reportId, 'needs-stamp');
      console.error('[ReportWatcher] Failed to stamp report processed:', error);
    }
  }

  /**
   * Auto-hide, then age-review intake. Each logs its own failure and never
   * throws, except a retry whose Keycast lookup timed out, which is left
   * unprocessed for its next try. Returns true when intake was skipped because
   * another report for the same account was already in it.
   */
  private async runReportSideEffects(
    event: ReportEvent,
    category: string,
    targetEventId: string | null,
    targetPubkeyTag: string[] | undefined,
    retry = false,
  ): Promise<boolean> {
    // Process auto-hide if enabled and category qualifies
    if (targetEventId) {
      try {
        await this.processAutoHide(event, category, targetEventId);
      } catch (error) {
        console.error('[ReportWatcher] Auto-hide processing failed:', error);
      }
    }

    // Create age review case for under-16 reports (pubkey-level).
    // Runs after auto-hide completes; both awaited so work survives DO eviction.
    // Gated on the same reading the moderator UI uses, not the auto-hide
    // category: a child-safety label elsewhere in the report must not
    // suppress the age review.
    const reportedPubkey = canonicalHex64(targetPubkeyTag?.[1]);
    const isUnderageReport = ageReviewCategory(event) === 'NS-underageUser';
    if (isUnderageReport && targetPubkeyTag && !reportedPubkey) {
      console.log('[ReportWatcher] Report p tag is not a 64-character hex id, skipping age review');
    }
    if (isUnderageReport && reportedPubkey && this.pendingAgeReviewPubkeys.has(reportedPubkey)) return true;
    if (isUnderageReport && reportedPubkey) {
      this.pendingAgeReviewPubkeys.add(reportedPubkey);
      try {
        await this.createAgeReviewCase(event, reportedPubkey, retry);
      } catch (error) {
        // A retry whose Keycast lookup timed out stays unprocessed for its next try.
        if (retry || error instanceof KeycastLookupTimeoutError) throw error;
        console.error('[ReportWatcher] Age review case creation failed:', error);
      } finally {
        this.pendingAgeReviewPubkeys.delete(reportedPubkey);
      }
    }
    return false;
  }

  private canBatchCatchUpReport(event: ReportEvent, handlerEnabled: boolean): boolean {
    if (!handlerEnabled) return true;
    const targetEventTag = event.tags.find(t => t[0] === 'e');
    const targetEventId = canonicalHex64(targetEventTag?.[1]);
    if (targetEventId && this.autoHideConfig?.enabled) {
      const category = reportCategory(event.tags);
      const adultReport = adultSexualCategory(category) && !getReportedList(event);
      const tier = this.autoHideConfig.tiers.find(t => t.categories.includes(category));
      if (adultReport || tier) return false;
    }
    const targetPubkeyTag = event.tags.find(t => t[0] === 'p');
    const reportedPubkey = canonicalHex64(targetPubkeyTag?.[1]);
    if (reportedPubkey && ageReviewCategory(event) === 'NS-underageUser') return false;
    return true;
  }

  private async handleReportBatch(reports: readonly SignedReport[], db: D1Database): Promise<void> {
    const verified: SignedReport[] = [];
    const markers = await this.state.storage.get<LiveReceipt>(reports.map(r => GAP_PREFIX + r.id));
    for (const report of reports) {
      if (!verifyEvent(report as unknown as NostrEvent)) continue;
      const receipt = this.unpersistedIndexGaps.get(report.id) ?? markers.get(GAP_PREFIX + report.id);
      if (!receipt) verified.push({ ...report, sig: report.sig as string });
      else await this.recoverOriginal(db, report, receipt);
    }
    // These need no auto-hide or age review (canBatchCatchUpReport), so they
    // are stamped processed as they are recorded.
    await this.recordVerifiedReports(verified, 'catchup', Math.floor(Date.now() / 1000), db, true);
    this.lastEventAt = Date.now();
    this.eventsProcessed += reports.length;
  }

  /**
   * Runs the handler again on reports recorded but never stamped processed,
   * past the grace period: the listener was evicted between recording a report
   * and finishing its handler, or the stamp failed. A batch per call. Never
   * throws.
   *
   * An ambiguous receipt is parked for human review and alerted separately.
   * It goes to the back of the queue. A report whose handler is still
   * running is skipped, and the read fetches that many extra rows so the
   * batch stays full. Each try is counted before the handler runs, reports
   * never tried or deferred go first, a report is tried again only after
   * REPORT_RETRY_BACKOFF_SECONDS, and after REPORT_RETRY_MAX_ATTEMPTS tries it
   * is given up and a person is alerted once (alertAbandonedReports).
   *
   * A re-run must not act twice, and relies on the handler's own checks: a
   * target already auto-hidden is skipped (isAlreadyAutoHidden), as is one a
   * moderator has since handled (hasBlockingHumanResolution); the threshold
   * tier counts distinct reporters, so a second pending row for the same
   * report does not move the count; the sexual quarantine keeps per-report
   * markers in storage; and age-review intake opens no case while the account
   * has an active one, nor (with its report guard) one this report already
   * opened or was attached to. A report created in a deliberate stop gets no
   * automation, as in catch-up.
   */
  private async retryUnprocessedReports(db: D1Database): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    await this.alertAbandonedReports(db, now);
    let reportIds: string[];
    try {
      reportIds = await findUnprocessedReportIds(
        db,
        now - REPORT_PROCESSING_GRACE_SECONDS,
        now - REPORT_RETRY_BACKOFF_SECONDS,
        REPORT_RETRY_BATCH_SIZE + this.inFlightReportIds.size,
      );
    } catch (error) {
      console.error('[ReportWatcher] Could not read unprocessed reports:', error);
      return;
    }
    let tried = 0;
    for (const reportId of reportIds) {
      if (tried >= REPORT_RETRY_BATCH_SIZE || !this.running) return;
      if (this.inFlightReportIds.has(reportId)) continue;
      // Timed when this try starts: earlier reports in the batch can take a
      // while, and the backoff and give-up alert count from this try.
      const triedAt = Math.floor(Date.now() / 1000);
      try {
        // Count the attempt and read the current copy together. A parse failure
        // counts toward the cap. A report already stamped by a live handler
        // does not count or run.
        // The normal retry cannot tell a lost D1 response from an
        // interrupted handler. Only the separate receipt repair can.
        const receipt = await this.indexGap(reportId);
        const retryDeferred = receipt?.ageDeferred && await db.prepare(`
          SELECT 1 FROM report_arrivals a JOIN report_index i ON i.report_id=a.report_id
          WHERE a.report_id=? AND a.first_seen_at=? AND a.processed_at IS NULL
            AND i.erased_at IS NULL AND i.hidden_reason IS NULL AND i.event_json IS NOT NULL
        `).bind(reportId, receipt.firstSeenAt).first();
        if (receipt && !retryDeferred) {
          // Back off without consuming an attempt, otherwise a full page
          // of ambiguous receipts could starve unrelated retries forever.
          await db.prepare('UPDATE report_arrivals SET retry_last_at=? WHERE report_id=? AND processed_at IS NULL')
            .bind(triedAt, reportId).run();
          continue;
        }
        const row = await markRetryAttempt(db, reportId, triedAt);
        if (!row) continue;
        tried += 1;
        const stoppedPeriods = await this.currentStoppedPeriods();
        // A stop may land while the attempt is counted. Give it back so it
        // does not count toward giving up. The backoff time stays.
        if (!this.running) {
          await refundRetryAttempt(db, reportId);
          return;
        }
        // A live copy may have started while the attempt was counted.
        if (this.inFlightReportIds.has(reportId)) {
          await refundRetryAttempt(db, reportId);
          continue;
        }
        const claim = this.claimedReportIds.get(reportId);
        if (claim === 'needs-stamp') {
          await this.stampReportProcessed(db, reportId);
          continue;
        }
        // A normal handler already ran here. Only incomplete retry handlers
        // and reports this listener has never claimed can run again.
        if (claim === 'handler' && !receipt?.ageDeferred) continue;
        const report = row.event_json === null ? null : JSON.parse(row.event_json) as SignedReport;
        if (!report || report.kind !== 1984 || canonicalHex64(report.id) !== reportId || !verifyEvent(report)) {
          // A missing, erased or invalid copy cannot authorize moderation.
          console.warn('[ReportWatcher] Unprocessed report has no valid stored copy; marking it processed');
          await markReportProcessed(db, reportId, triedAt);
          continue;
        }
        this.claimReport(reportId, 'retry');
        const handlerEnabled = reportHandlerEnabled(report.created_at, stoppedPeriods);
        if (receipt?.ageDeferred) {
          // Keep the normal retry budget and timeout, but never run a
          // completed hide again. Preserve the original arrival on repair.
          if (handlerEnabled && await this.runReportSideEffects(report, reportCategory(report.tags),
            null, report.tags.find(t => t[0] === 'p'), true)) continue;
          const done = { firstSeenAt: receipt.firstSeenAt, processedAt: Math.floor(Date.now() / 1000) };
          await this.saveIndexGap(reportId, done);
          await this.restoreReceipt(db, report, done.firstSeenAt, done.processedAt);
          continue;
        }
        console.log('[ReportWatcher] Processing a report that was recorded but never processed');
        await this.handleReportEvent(report, { source: 'catchup', preClaimed: true, sideEffects: handlerEnabled, retry: true });
      } catch (error) {
        console.error('[ReportWatcher] Retry of an unprocessed report failed:', error);
      }
    }
  }

  /** One alert for reports the retry has given up on, so a person reviews them. Never throws. */
  private async alertAbandonedReports(db: D1Database, now: number): Promise<void> {
    try {
      const ids = await findAbandonedReports(db, now - REPORT_RETRY_BACKOFF_SECONDS, 20);
      if (ids.length === 0) return;
      const delivered = await sendReportIndexAlert(
        this.env,
        `${ids.length === 1 ? 'A report was' : `${ids.length} reports were`} recorded but could not be processed after `
        + `${REPORT_RETRY_MAX_ATTEMPTS} tries, so auto-hide and age-review intake may not have run for `
        + `${ids.length === 1 ? 'it' : 'them'}, and nothing will retry them. They still show in the moderator queue: `
        + 'review them by hand. Report ids: '
        + `${ids.join(', ')}`,
      );
      if (delivered) await markRetryAlerted(db, ids, now);
    } catch (error) {
      console.error('[ReportWatcher] Could not alert about given-up reports:', error);
    }
  }

  // Live redelivery, restart walks and scheduled repairs must agree. Never
  // replay a completed action or infer completion from an interrupted receipt.
  private async recoverOriginal(db: D1Database, report: SignedReport, receipt: LiveReceipt) {
    if (report.kind !== 1984 || !verifyEvent(report as NostrEvent)) return;
    if (receipt.processedAt != null) {
      await this.restoreReceipt(db, report, receipt.firstSeenAt, receipt.processedAt);
    } else if (receipt.ageDeferred || receipt.unstarted) {
      if (this.claimedReportIds.has(report.id)) this.claimedReportIds.set(report.id, 'retry');
      await this.recordVerifiedReports([report], 'live', receipt.firstSeenAt, db);
      // The normal retry queue now owns this untouched report. An age
      // deferral instead keeps its marker to suppress the completed hide.
      if (receipt.unstarted) await this.state.storage.delete(GAP_PREFIX + report.id);
    }
  }

  // Re-fetch a small batch by exact id. No report body is copied to DO
  // storage and no moderation handler is called by this repair.
  private async repairCompletedReceipts(db: D1Database): Promise<void> {
    const prefix = GAP_PREFIX;
    // Rotate past unavailable originals so they cannot starve later repairs.
    const cursor = 'today-repair-cursor';
    const startAfter = await this.state.storage.get<string>(cursor);
    const gaps = await this.state.storage.list<LiveReceipt>(
      { prefix, limit: 10, ...(startAfter ? { startAfter } : {}) });
    if (gaps.size === 10) await this.state.storage.put(cursor, [...gaps.keys()][9]);
    else if (startAfter) await this.state.storage.delete(cursor);
    // The existing report-index alarm is independent of optional Today
    // delivery. Alert once for uncertain outcomes, retrying failed delivery.
    const overdue = [...gaps].filter(([key, r]) => !r.alerted && r.processedAt == null
      && !this.inFlightReportIds.has(key.slice(prefix.length))
      && r.firstSeenAt <= Math.floor(Date.now() / 1000) - REPORT_PROCESSING_GRACE_SECONDS);
    if (overdue.length && await sendReportIndexAlert(this.env,
      `${overdue.length} live report receipts remain incomplete. Check intake and existing actions before any intervention.`)) {
      await this.state.storage.transaction(async tx => {
        for (const [key, old] of overdue) {
          const current = await tx.get<LiveReceipt>(key);
          if (current && current.firstSeenAt === old.firstSeenAt && current.processedAt == null) {
            await tx.put(key, { ...current, alerted: true });
          }
        }
      });
    }
    const ids: string[] = [];
    const repair = async (id: string, event: NostrEvent) => {
      const receipt = gaps.get(prefix + id);
      if (!receipt || event?.id !== id) return;
      await this.recoverOriginal(db, event as SignedReport, receipt);
    };
    // The original batch may have committed even though the live caller
    // lost the response. Prefer a verified local copy in that case. Never
    // fetch around an erasure, hidden copy or timing conflict.
    for (const [key, receipt] of gaps) {
      if (receipt.processedAt == null && !receipt.ageDeferred && !receipt.unstarted) continue;
      const id = key.slice(prefix.length);
      try {
        const local = await db.prepare(`SELECT i.report_id, i.erased_at, i.hidden_reason, i.event_json,
          a.first_seen_at, a.processed_at FROM (SELECT ? AS id) k
          LEFT JOIN report_index i ON i.report_id=k.id LEFT JOIN report_arrivals a ON a.report_id=k.id`)
          .bind(id).first<{report_id: string | null; erased_at: number | null; hidden_reason: string | null;
            event_json: string | null; first_seen_at: number | null; processed_at: number | null}>();
        if (!local || local.erased_at != null || local.hidden_reason != null
            || (local.first_seen_at != null && local.first_seen_at !== receipt.firstSeenAt)
            || (local.processed_at != null && local.processed_at !== receipt.processedAt)) continue;
        if (!local.report_id) ids.push(id);
        else if (local.event_json && !(receipt.ageDeferred && local.first_seen_at != null)) {
          await repair(id, JSON.parse(local.event_json));
        }
      } catch {
        console.error('[ReportWatcher] Local receipt repair incomplete');
      }
    }
    if (!ids.length) return;
    const result = await queryRelay({ kinds: [1984], ids, limit: ids.length }, this.env.RELAY_URL,
      { timeoutMs: 3000, byteBudget: 1024 * 1024 });
    // A budget stop can still supply verified originals. Each receipt is
    // independently verifiable, so retire complete matches and retry the rest.
    for (const candidate of (result.events ?? []).slice(0, ids.length)) {
      try {
        const event = candidate as NostrEvent;
        if (ids.includes(event?.id)) await repair(event.id, event);
      } catch {
        console.error('[ReportWatcher] Receipt repair incomplete');
      }
    }
  }

  private async restoreReceipt(db: D1Database, report: SignedReport, firstSeenAt: number, processedAt: number) {
    const results = await db.batch([
      ...reportArrivalStatements(db, [report.id], firstSeenAt, processedAt),
      db.prepare(`UPDATE report_arrivals SET processed_at=?
        WHERE report_id=? AND first_seen_at=? AND processed_at IS NULL`).bind(processedAt, report.id, firstSeenAt),
      ...reportIndexRowStatements(db, [report], 'live', firstSeenAt),
      db.prepare(`SELECT 1 FROM report_arrivals WHERE report_id=? AND first_seen_at=? AND processed_at=?`)
        .bind(report.id, firstSeenAt, processedAt),
    ]);
    // A conflicting record needs investigation. Failed reference writes
    // also leave the marker in place so the next pass can finish them.
    if (!results[results.length - 1].results.length) return;
    await runStatements(db, reportIndexRefStatements(db, [report]));
    await this.state.storage.delete(GAP_PREFIX + report.id);
  }

  private async indexGapsReconciled(): Promise<boolean> {
    if (!this.env.DB || this.unpersistedIndexGaps.size) return false;
    if ((await this.state.storage.list({ prefix: 'today-incomplete-second:', limit: 1 })).size) return false;
    return (await this.state.storage.list({ prefix: GAP_PREFIX, limit: 1 })).size === 0
      && this.unpersistedIndexGaps.size === 0;
  }

  private async recordVerifiedReports(
    reports: readonly SignedReport[],
    source: ReportIndexSource,
    now: number,
    db: D1Database,
    // True when the reports have nothing to run, so they are stamped processed
    // in the same write that records them.
    processed = false,
  ): Promise<void> {
    if (reports.length === 0) return;
    if (!this.schemaReady) {
      await ensureSchema(db);
      this.schemaReady = true;
    }
    for (let i = 0; i < reports.length; i += CATCHUP_INDEX_BATCH_SIZE) {
      const chunk = reports.slice(i, i + CATCHUP_INDEX_BATCH_SIZE);
      // First batch: arrivals and index rows, atomic and well within D1's
      // 50-statement and 100-parameter limits (1 arrival statement, or 2 when
      // stamped processed, + up to 5 index-row statements for 50 reports).
      // Anyone can publish a kind 1984 with thousands of e/p tags, and putting
      // refs in the same batch would overflow D1's 50-statement limit and
      // leave the report unseen.
      await db.batch([
        ...reportArrivalStatements(db, chunk.map(r => r.id), now, processed ? now : undefined),
        ...reportIndexRowStatements(db, chunk, source, now),
      ]);
      // Write refs separately after recording the report as seen. Catch-up
      // skips seen reports, so missing refs wait for the full reconcile.
      try {
        await runStatements(db, reportIndexRefStatements(db, chunk));
      } catch (error) {
        console.error('[ReportWatcher] Failed to record report index refs:', error);
      }
    }
  }

  private async processAutoHide(
    event: ReportEvent,
    category: string,
    targetEventId: string,
    advanceNow = true,
  ): Promise<void> {
    const db = this.activeDb;
    if (!this.schemaReady && db) {
      try {
        await ensureSchema(db);
        this.schemaReady = true;
      } catch (error) {
        console.error('[ReportWatcher] Failed to ensure schema:', error);
      }
    }

    const config = this.autoHideConfig;
    if (!config || !config.enabled) {
      console.log('[ReportWatcher] Auto-hide disabled, skipping');
      return;
    }

    const adultReport = adultSexualCategory(category) && !getReportedList(event);
    const quarantineActivated = adultReport && (this.env.SEXUAL_QUARANTINE_ENABLED === 'true'
      || await this.state.storage.get('sexual-quarantine-activated'));
    if (quarantineActivated) {
      const legacyTier = config.tiers.find(t => t.categories.includes(category));
      // Preserve an explicitly configured category's trust and count policy.
      // Canonical adult fallback is only for an otherwise unconfigured alias.
      const videoTier = legacyTier || config.tiers.find(t => t.categories.some(c => adultSexualCategory(c)));
      const client = event.tags.find(t => t[0] === 'client')?.[1]?.trim().toLowerCase();
      const trusted = config.trustedClients.some(c => c.trim().toLowerCase() === client);
      // An ignored/untrusted report must not pin replay behind an unavailable
      // target. videoTier is the exact-category tier whenever one exists.
      if (!videoTier || (videoTier.requireTrustedClient && !trusted)) {
        // Preserve the existing skipped-report audit without forcing a target
        // read. This marker deduplicates replay but never fences later admission
        // if the configured client policy changes.
        await this.processLegacySexualReport(event, category, targetEventId, `sexual-ignored-logged:${targetEventId}:${event.id}`);
        return;
      }
      // Rejection is permanent for these bytes. Throwing would hold the replay
      // window on this report forever, so alert and skip it instead.
      const wire = JSON.parse(JSON.stringify(event)) as NostrEvent;
      if (JSON.stringify(wire).length > 60_000 || wire.kind !== 1984 || !verifyEvent(wire)) {
        console.error(`[ALERT] Sexual quarantine report ${event.id} not admitted: invalid signature or over the evidence bound`);
        return;
      }
      // A backstop: intake and replay already drop a target that is not a
      // 64-character hex id and lowercase the rest (#315), so no current
      // caller reaches this.
      if (!isLowerHex64(targetEventId)) {
        console.error(`[ALERT] Sexual quarantine report ${wire.id} not admitted: invalid target identifier`);
        return;
      }
      const legacyKey = `sexual-legacy-processed:${targetEventId}:${event.id}`;
      if (await this.state.storage.get(legacyKey)) return;
      const q = this.sexualQuarantine();
      const existing = await q.get(targetEventId);
      const absentKey = `sexual-absent:${targetEventId}:${event.id}`;
      const boundKey = `sexual-target-bound:${targetEventId}:${event.id}`;
      if (await this.state.storage.get(absentKey) || await this.state.storage.get(boundKey)) return;
      let nonvideo = existing?.state === 'out_of_scope';
      let snapshot: QuarantineSnapshot | undefined;
      if (!nonvideo && !existing?.snapshot) {
        // IO validates the target signature before throwing OutsideVideoScope.
        // Transport uncertainty retains replay. A confirmed absent response is
        // archived separately so one missing target cannot pin unrelated reports.
        try { snapshot = await createQuarantineIO(this.quarantineEnv).snapshot(targetEventId); }
        catch (error) {
          if (error instanceof ConfirmedAbsentTarget || error instanceof TargetEvidenceLimit) {
            const archiveKey = error instanceof TargetEvidenceLimit ? boundKey : absentKey;
            const disposition = error instanceof TargetEvidenceLimit ? 'target evidence exceeds capture limit' : 'target absent';
            const source = JSON.stringify(wire);
            await this.state.storage.transaction(async tx => {
              const parts = Math.ceil(source.length / 16000);
              for (let part = 0; part < parts; part++) await tx.put(`${archiveKey}:part:${part}`, source.slice(part * 16000, (part + 1) * 16000));
              await tx.put(archiveKey, { targetId: targetEventId, reportId: event.id, category, disposition, parts, receivedAt: Date.now() });
            });
            console.error(`[ALERT] Sexual quarantine ${disposition}: ${targetEventId}; archived report ${event.id} for backfill review`);
            return;
          }
          if (!(error instanceof OutsideVideoScope)) throw error;
          nonvideo = true;
        }
      }
      if (nonvideo) {
        await this.processLegacySexualReport(event, category, targetEventId, legacyKey);
        return;
      }

      // Once activated, video admission rollback must not resume base bans:
      // those cannot be released by this stream's named-hold Restore.
      if (this.env.SEXUAL_QUARANTINE_ENABLED !== 'true') return;
      let hideTriggered = false;
      const admitted = await this.state.blockConcurrencyWhile(async () => {
        // Decided cases still retain incoming evidence. admit() keeps their
        // human intent final, so this cannot re-hide a restored event. Other
        // human resolutions continue to fence new/undecided case admission.
        const currentCase = await q.get(targetEventId);
        if (!currentCase?.actor) {
          const human = await this.hasBlockingHumanResolution(targetEventId, false);
          if (human !== false) return false;
        }
        const before = currentCase?.goal;
        const admittedCase = await q.admit(targetEventId, { id: event.id, pubkey: event.pubkey, reason: category,
          source: JSON.parse(JSON.stringify(wire)) as object }, // A legacy fractional threshold means the next whole reporter count.
          Math.max(2, Math.ceil(videoTier.threshold)), snapshot);
        // This report is the one that sent the case to a hide: an automated
        // hide action, counted like a legacy hide.
        hideTriggered = before !== 'hide' && admittedCase?.goal === 'hide';
        return true;
      });
      if (!admitted) return;
      if (hideTriggered) this.noteAutoAction(event.id);
      await this.scheduleHealthCheck();
      if (advanceNow) await q.advance(targetEventId);
      return;
    }
    await this.processLegacyAutoHide(event, category, targetEventId);
  }

  private async processLegacySexualReport(event: ReportEvent, category: string, targetEventId: string, key: string): Promise<void> {
    const pending = this.pendingLegacySexualReports.get(key);
    if (pending) return pending;
    const work = (async () => {
      if (await this.state.storage.get(key)) return;
      await this.processLegacyAutoHide(event, category, targetEventId);
      // Records processing, not confirmed enforcement: the legacy writer keeps
      // its existing skip/failure policy. Prevent duplicate replay decisions.
      await this.state.storage.put(key, true);
    })();
    this.pendingLegacySexualReports.set(key, work);
    try { await work; } finally { this.pendingLegacySexualReports.delete(key); }
  }

  private async processLegacyAutoHide(event: ReportEvent, category: string, targetEventId: string): Promise<void> {
    const config = this.autoHideConfig;
    if (!config?.enabled) return;
    // Find which tier this category belongs to
    const tier = config.tiers.find(t => t.categories.includes(category));
    if (!tier) {
      console.log(`[ReportWatcher] Category '${category}' not in any auto-hide tier, skipping`);
      return;
    }

    // List reports go to human review, never to an automatic hide. Divine
    // clients name the reported list in an `a` tag (see shared/list-report).
    if (getReportedList(event)) {
      console.log(`[ReportWatcher] List report for ${targetEventId}, leaving it to human review`);
      // A category in the immediate tier would have hidden a video on this one
      // report, so the list report raises an alert instead of waiting silently.
      if (isImmediateAutoHideTier(tier)) {
        console.error(`[ALERT] [ReportWatcher] Immediate-tier list report for ${targetEventId} (${category}) needs human review`);
      }
      await this.logDecision({
        targetType: 'event',
        targetId: targetEventId,
        action: AUTO_HIDE_ACTION.skipped,
        reason: `${category}: list report, human review`,
        reportId: event.id,
        reporterPubkey: event.pubkey,
      });
      return;
    }

    // Check trusted-client gate if tier requires it.
    //
    // Matched case-insensitively: per NIP-89 this tag element is a display name, not a
    // stable identifier, so its casing is each app's choice and shouldn't decide
    // enforcement. divine-mobile sends `Divine` while TRUSTED_CLIENTS carries the
    // stylized `diVine`, so an exact match skipped mobile reports.
    if (tier.requireTrustedClient) {
      const clientTag = event.tags.find((t: string[]) => t[0] === 'client');
      const clientName = clientTag?.[1];
      const normalizedClient = clientName?.trim().toLowerCase();

      if (!normalizedClient || !config.trustedClients.some(c => c.trim().toLowerCase() === normalizedClient)) {
        console.log(`[ReportWatcher] Report from untrusted client '${clientName || 'none'}', skipping (tier: ${tier.name})`);
        await this.logDecision({
          targetType: 'event',
          targetId: targetEventId,
          action: AUTO_HIDE_ACTION.skipped,
          reason: `${category}: untrusted client (${clientName || 'no client tag'})`,
          reportId: event.id,
          reporterPubkey: event.pubkey,
        });
        return;
      }
    }

    // A raw allow changes relay visibility without superseding the durable human
    // decision. Re-admit enforcement until a successful hide consumes this marker.
    const rawAllow = await this.state.storage.get<string>(this.visibilityStorageKey(targetEventId)) === 'raw-allow';
    const blockingHumanResolution = await this.hasBlockingHumanResolution(targetEventId, rawAllow);
    if (blockingHumanResolution === null) {
      console.error(`[ALERT] [ReportWatcher] Auto-hide skipped for ${targetEventId}: human-review state unavailable`);
      await this.logDecision({
        targetType: 'event',
        targetId: targetEventId,
        action: AUTO_HIDE_ACTION.skipped,
        reason: `${category}: human-review state unavailable`,
        reportId: event.id,
        reporterPubkey: event.pubkey,
      });
      return;
    }
    if (blockingHumanResolution) {
      console.log(`[ReportWatcher] Event ${targetEventId} has human resolution, skipping auto-hide`);
      return;
    }

    if (await this.isAlreadyAutoHidden(targetEventId)) {
      console.log(`[ReportWatcher] Event ${targetEventId} already auto-hidden, skipping`);
      return;
    }

    // Immediate tier: single report triggers ban
    if (isImmediateAutoHideTier(tier)) {
      await this.executeAutoHide(event, category, targetEventId, tier.name);
      return;
    }

    // Threshold tier: count unique reporters, ban when threshold met
    await this.processThresholdAutoHide(event, category, targetEventId, tier);
  }

  private async processThresholdAutoHide(
    event: ReportEvent,
    category: string,
    targetEventId: string,
    tier: AutoHideTier
  ): Promise<void> {
    if (!isThresholdAutoHideTier(tier)) {
      return;
    }

    await this.logDecision({
      targetType: 'event',
      targetId: targetEventId,
      action: AUTO_HIDE_ACTION.pending,
      reason: `${category}: awaiting threshold (${tier.name}, need ${tier.threshold})`,
      reportId: event.id,
      reporterPubkey: event.pubkey,
    });

    const count = await this.countUniqueReporters(targetEventId, category);

    if (count >= tier.threshold) {
      console.log(`[ReportWatcher] Threshold met for ${targetEventId} (${count}/${tier.threshold})`);
      await this.executeAutoHide(event, category, targetEventId, tier.name);
    } else {
      console.log(`[ReportWatcher] Below threshold for ${targetEventId} (${count}/${tier.threshold})`);
    }
  }

  private async executeAutoHide(
    event: ReportEvent,
    category: string,
    targetEventId: string,
    tierName: string
  ): Promise<void> {
    await this.state.blockConcurrencyWhile(async () => {
      try {
        await this.executeAutoHideSerialized(event, category, targetEventId, tierName);
      } catch (error) {
        console.error('[ReportWatcher] Serialized auto-hide failed:', error);
      }
    });
  }

  private async executeAutoHideSerialized(
    event: ReportEvent,
    category: string,
    targetEventId: string,
    tierName: string
  ): Promise<void> {
    const visibility = await this.state.storage.get<string>(this.visibilityStorageKey(targetEventId));
    if (['allow', UNRESOLVED_AUTO_HIDE_VISIBILITY, UNRESOLVED_HUMAN_HIDE_VISIBILITY].includes(visibility || '')) {
      const reason = visibility === 'allow'
        ? 'restored visibility was not recorded'
        : 'post-ban visibility remains unresolved';
      console.error(`[ALERT] [ReportWatcher] Serialized auto-hide skipped for ${targetEventId}: ${reason}`);
      await this.logDecision({
        targetType: 'event',
        targetId: targetEventId,
        action: AUTO_HIDE_ACTION.skipped,
        reason: `${category}: ${reason}`,
        reportId: event.id,
        reporterPubkey: event.pubkey,
      });
      return;
    }
    // The first check happens before tier processing. Recheck both the durable
    // decision and raw visibility override inside the same gate used by human actions.
    const rawAllow = await this.state.storage.get<string>(this.visibilityStorageKey(targetEventId)) === 'raw-allow';
    const blockingHumanResolution = await this.hasBlockingHumanResolution(targetEventId, rawAllow);
    if (blockingHumanResolution === null) {
      console.error(`[ALERT] [ReportWatcher] Serialized auto-hide skipped for ${targetEventId}: human-review state unavailable`);
      await this.logDecision({
        targetType: 'event',
        targetId: targetEventId,
        action: AUTO_HIDE_ACTION.skipped,
        reason: `${category}: human-review state unavailable inside visibility gate`,
        reportId: event.id,
        reporterPubkey: event.pubkey,
      });
      return;
    }
    if (blockingHumanResolution) {
      console.log(`[ReportWatcher] Event ${targetEventId} received a human resolution before auto-hide execution`);
      return;
    }

    console.log(`[ReportWatcher] Auto-hiding event ${targetEventId} (tier: ${tierName})`);

    const reason = `Auto-hidden: ${category} report (tier: ${tierName}, report_id: ${event.id})`;
    const result = await callNip86Rpc('banevent', [targetEventId, reason], this.env);

    if (result.success) {
      const visibilityKey = this.visibilityStorageKey(targetEventId);
      // A restore can race this pass after its first hasHumanResolution check.
      // Recheck the direction-bearing action after the ban and compensate only
      // for a restore; hides and deletes set the permanent reviewed bit too.
      const humanRestore = await this.hasHumanRestore(targetEventId);
      if (humanRestore === null) {
        const visibility = await this.state.storage.get<string>(visibilityKey);
        await this.state.storage.put(
          visibilityKey,
          visibility === 'hide' ? UNRESOLVED_HUMAN_HIDE_VISIBILITY : UNRESOLVED_AUTO_HIDE_VISIBILITY,
        );
        console.error(`[ALERT] [ReportWatcher] Auto-hide outcome unresolved for ${targetEventId}: human restore state unavailable after relay ban`);
        await this.logDecision({
          targetType: 'event',
          targetId: targetEventId,
          action: AUTO_HIDE_ACTION.unresolved,
          reason: `${category}: human restore state unavailable after relay ban`,
          reportId: event.id,
          reporterPubkey: event.pubkey,
        });
        return;
      }
      if (humanRestore) {
        await this.state.storage.put(visibilityKey, 'allow');
        const restore = await callNip86Rpc('allowevent', [targetEventId], this.env);
        if (restore.success) {
          await this.state.storage.delete(visibilityKey);
          console.log(`[ReportWatcher] Reversed raced auto-hide for human-reviewed event ${targetEventId}`);
          await this.logDecision({
            targetType: 'event',
            targetId: targetEventId,
            action: AUTO_HIDE_ACTION.reversed,
            reason: `${category}: raced human restore took precedence`,
            reportId: event.id,
            reporterPubkey: event.pubkey,
          });
          return;
        }
        console.error(`[ReportWatcher] Failed to reverse raced auto-hide: ${restore.error}`);
        await this.logDecision({
          targetType: 'event',
          targetId: targetEventId,
          action: AUTO_HIDE_ACTION.restoreFailed,
          reason: `${category}: failed to reverse raced human restore: ${restore.error}`,
          reportId: event.id,
          reporterPubkey: event.pubkey,
        });
        return;
      }

      if (await this.state.storage.get<string>(visibilityKey) !== 'hide') {
        await this.state.storage.delete(visibilityKey);
      }

      console.log(`[ReportWatcher] Successfully auto-hidden event ${targetEventId}`);
      this.eventsAutoHidden++;
      this.noteAutoAction(event.id);
      await this.persistState();

      await this.logDecision({
        targetType: 'event',
        targetId: targetEventId,
        action: AUTO_HIDE_ACTION.hidden,
        reason: category,
        reportId: event.id,
        reporterPubkey: event.pubkey,
      });
    } else {
      console.error(`[ReportWatcher] Failed to auto-hide event: ${result.error}`);

      await this.logDecision({
        targetType: 'event',
        targetId: targetEventId,
        action: AUTO_HIDE_ACTION.failed,
        reason: `${category}: ${result.error}`,
        reportId: event.id,
        reporterPubkey: event.pubkey,
      });
    }
  }

  private async countUniqueReporters(targetEventId: string, category: string): Promise<number> {
    const db = this.activeDb;
    if (!db) {
      console.warn('[ReportWatcher] D1 not available for reporter count');
      return 0;
    }

    try {
      const result = await db.prepare(`
        SELECT COUNT(DISTINCT reporter_pubkey) as count
        FROM moderation_decisions
        WHERE target_id = ?
          AND action IN (?, ?)
          AND (reason = ? OR reason LIKE ?)
      `).bind(
        targetEventId,
        AUTO_HIDE_ACTION.pending,
        AUTO_HIDE_ACTION.hidden,
        category,
        `${category}:%`
      ).first<{ count: number }>();

      return result?.count ?? 0;
    } catch (error) {
      console.error('[ReportWatcher] Failed to count reporters:', error);
      return 0;
    }
  }

  /**
   * Check if an event was already auto-hidden (for deduplication)
   */
  private async isAlreadyAutoHidden(targetEventId: string): Promise<boolean> {
    if (await this.state.storage.get<string>(this.visibilityStorageKey(targetEventId)) === 'raw-allow') {
      return false;
    }
    const db = this.activeDb;
    if (!db) {
      // No D1 available - can't dedupe, allow processing
      console.warn('[ReportWatcher] D1 not available for deduplication check');
      return false;
    }

    try {
      const result = await db.prepare(`
        SELECT 1 FROM moderation_decisions
        WHERE target_type = 'event'
          AND target_id = ?
          AND action IN (?, ?)
        LIMIT 1
      `).bind(targetEventId, AUTO_HIDE_ACTION.hidden, AUTO_HIDE_ACTION.confirmed).first();

      return result !== null;
    } catch (error) {
      console.error('[ReportWatcher] Failed to check auto-hide status:', error);
      // On error, allow processing (fail open for enforcement)
      return false;
    }
  }

  /**
   * Check if a human moderator has already made a decision on this target.
   * Reads from moderation_targets (persistent, survives reopen).
   */
  private async hasHumanResolution(targetEventId: string): Promise<boolean | null> {
    const db = this.activeDb;
    if (!db) {
      console.error(`[ALERT] [ReportWatcher] Cannot check human resolution for ${targetEventId}: D1 is not bound`);
      return null;
    }

    try {
      const result = await db.prepare(`
        SELECT 1 FROM moderation_targets
        WHERE target_id = ? AND ever_human_reviewed = 1
      `).bind(targetEventId).first();

      return result !== null;
    } catch (error) {
      console.error('[ReportWatcher] Failed to check human resolution:', error);
      return null;
    }
  }

  private async hasBlockingHumanResolution(targetEventId: string, rawAllow: boolean): Promise<boolean | null> {
    const humanResolution = await this.hasHumanResolution(targetEventId);
    if (humanResolution !== true || !rawAllow) return humanResolution;

    // A raw visibility override supersedes a prior hide/confirmation for report
    // admission, but it must never supersede an explicit human restore.
    return this.hasHumanRestore(targetEventId);
  }

  /**
   * Whether the latest human decision specifically restores this event.
   * The permanent reviewed bit alone is direction-free: hides and deletes set it too.
   */
  private async hasHumanRestore(targetEventId: string): Promise<boolean | null> {
    const db = this.activeDb;
    if (!db) return false;

    try {
      return await hasLatestHumanRestore(db, targetEventId);
    } catch (error) {
      console.error('[ReportWatcher] Failed to check latest human action:', error);
      return null;
    }
  }

  /**
   * Log moderation decision to D1
   */
  private async logDecision(decision: {
    targetType: string;
    targetId: string;
    action: string;
    reason: string;
    reportId: string;
    reporterPubkey: string | null;
    moderatorPubkey?: string;
  }): Promise<boolean> {
    const db = this.activeDb;
    if (!db) {
      console.warn('[ReportWatcher] D1 database not available, skipping log');
      return false;
    }

    try {
      await db.prepare(`
        INSERT INTO moderation_decisions
        (target_type, target_id, action, reason, moderator_pubkey, report_id, reporter_pubkey, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
      `).bind(
        decision.targetType,
        decision.targetId,
        decision.action,
        decision.reason,
        decision.moderatorPubkey || AUTOMATED_MODERATOR,
        decision.reportId,
        decision.reporterPubkey
      ).run();

      console.log(`[ReportWatcher] Logged decision: ${decision.action}`);
      return true;
    } catch (error) {
      console.error('[ReportWatcher] Failed to log decision:', error);
      return false;
    }
  }

  private async recordAutoHideHumanDecision(
    operation: EventVisibilityOperation,
    action: string,
    lastHumanAction?: string,
  ): Promise<boolean> {
    if (!this.env.DB) return false;
    const targetStatement = lastHumanAction
      ? this.env.DB.prepare(`
          INSERT INTO moderation_targets (target_id, target_type, ever_human_reviewed, last_human_action)
          VALUES (?, 'event', 1, ?)
          ON CONFLICT(target_id) DO UPDATE SET
            ever_human_reviewed = 1,
            last_human_action = excluded.last_human_action
        `).bind(operation.eventId, lastHumanAction)
      : this.env.DB.prepare(`
          INSERT INTO moderation_targets (target_id, target_type, ever_human_reviewed)
          VALUES (?, 'event', 1)
          ON CONFLICT(target_id) DO UPDATE SET ever_human_reviewed = 1
        `).bind(operation.eventId);
    try {
      await this.env.DB.batch([
        this.env.DB.prepare(`
          INSERT INTO moderation_decisions
          (target_type, target_id, action, reason, moderator_pubkey, report_id, reporter_pubkey, created_at)
          VALUES ('event', ?, ?, ?, ?, ?, ?, datetime('now'))
        `).bind(
          operation.eventId,
          action,
          operation.reason || operation.humanAction || 'human review',
          operation.moderatorPubkey || AUTOMATED_MODERATOR,
          operation.reportId || '',
          operation.reporterPubkey || '',
        ),
        targetStatement,
      ]);
      return true;
    } catch (error) {
      console.error(`[ReportWatcher] Failed to record ${action}:`, error);
      return false;
    }
  }

  private visibilityStorageKey(eventId: string): string {
    return `event-visibility:${eventId}`;
  }

  private async createAgeReviewCase(event: ReportEvent, reportedPubkey: string, retry = false): Promise<void> {
    // Every case lookup is by lowercase pubkey (#313). handleReportEvent
    // lowercases the tag; this holds any other caller to the same form.
    if (!isLowerHex64(reportedPubkey)) {
      console.error('[ReportWatcher] Refusing to open an age review case: pubkey is not lowercase hex');
      return;
    }
    const db = this.activeDb;
    if (!db) {
      console.warn('[ReportWatcher] D1 database not available, cannot create age review case');
      return;
    }

    if (!this.schemaReady) {
      try {
        await ensureSchema(db);
        this.schemaReady = true;
      } catch (error) {
        console.error('[ReportWatcher] Failed to ensure schema:', error);
        if (retry) throw error;
        return;
      }
    }

    await openReportedAgeReviewCase(
      db,
      this.env,
      reportedPubkey,
      { kind: 'report', reportEventId: event.id, reporterPubkey: event.pubkey },
      (decision) => this.logDecision(decision),
      '[ReportWatcher]',
      retry ? { keycastTimeoutMs: REPORT_RETRY_KEYCAST_TIMEOUT_MS } : {},
    );
  }

  /**
   * Alarm handler for reconnection and health checks
   */
  async alarm(): Promise<void> {
    console.log('[ReportWatcher] Alarm triggered');

    // Reconnect first. Case recovery and replay below make slow network calls,
    // and live auto-hide for every category waits on this socket.
    if (this.running) {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        console.log('[ReportWatcher] Connection lost, reconnecting...');
        this.connectToRelay();
      } else {
        console.log('[ReportWatcher] Connection healthy');
      }
    }

    // A connection whose plan failed (D1 down at connect) retries it here, in
    // the background like the connect does, while its socket stays open.
    if (this.running && !this.catchUpPlannedForConnection && this.env.DB
      && this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.state.waitUntil(this.planAndRunCatchUp(this.ws));
    }

    // Heartbeat for restart catch-up: only a live socket whose catch-up window
    // is already saved and whose live subscription has reached EOSE may
    // advance it. Without EOSE the relay may be delivering nothing, and a stamp
    // would move the next catch-up window past reports filed meanwhile.
    // Non-critical, so its own try/catch.
    // Preserve restart overlap until a failed live receipt is durable.
    for (const [id, receipt] of [...this.unpersistedIndexGaps].slice(0, 10)) {
      if (this.unpersistedIndexGaps.get(id) !== receipt) continue;
      if (receipt.unstarted) await this.deferUnstarted(id, receipt.firstSeenAt);
      else await this.saveIndexGap(id, receipt);
    }
    if (this.env.DB && this.readyIntakeSocket() && !this.unpersistedIndexGaps.size) {
      try {
        await metaStatement(this.env.DB, 'watcher_last_alive_at', Math.floor(Date.now() / 1000)).run();
      } catch (error) {
        console.error('[ReportWatcher] Failed to stamp watcher heartbeat:', error);
      }
    }

    if (await this.state.storage.get('sexual-jobs-exist')) {
      // Case recovery must not abort the watcher's next health check.
      try {
        await this.sexualQuarantine().tick();
      } catch (error) {
        console.error('[ALERT] Sexual quarantine recovery incomplete; retry scheduled:', error);
      }
      const sexualJobs = await this.state.storage.list({ prefix: 'sexual-job:', limit: 1 });
      if (sexualJobs.size) await this.scheduleHealthCheck();
    }

    // Classification recovery remains necessary after admission rollback: a
    // failed target lookup may still belong to the unchanged non-video writer.
    // processAutoHide keeps new video holds disabled while replay retains its
    // durable cursor on uncertainty.
    const replayActivated = this.env.SEXUAL_QUARANTINE_ENABLED === 'true'
      || await this.state.storage.get('sexual-quarantine-activated');
    if (this.running && replayActivated && this.autoHideConfig?.enabled) {
      try {
        await replayAdultReports(this.state.storage, this.env.RELAY_URL, async (event, category, target) => {
          // A stop during the replay: nothing more runs, and the throw keeps
          // the cursor so the next start replays the rest.
          if (!this.running) throw new ReplayStopped();
          // Same gate as catch-up, read as it stands for each report (a stop
          // and a start can land during the run): no automated action on a
          // report created while the watcher was deliberately stopped. It
          // includes the clock margin after the /start. The replay also
          // re-reads live arrivals, so a report from those two minutes whose
          // live handling failed is not recovered here. Accepted: the window
          // is short and the report stays in the queue for a moderator.
          if (inStoppedPeriod(event.created_at, await this.currentStoppedPeriods())) return;
          if (await this.hasBlockingHumanResolution(target, false) === null) throw new Error('Review state unavailable');
          await this.processAutoHide(event, category, target, false);
        });
      } catch (error) {
        if (error instanceof ReplayStopped) console.log('[ReportWatcher] Stopped during the sexual report replay; cursor retained');
        else console.error('[ALERT] Sexual report replay incomplete; cursor retained');
      }
      await this.scheduleHealthCheck();
    }

    if (!this.running) {
      console.log('[ReportWatcher] Not running, skipping alarm');
      return;
    }

    // Schedule next health check
    await this.scheduleHealthCheck();
  }

  private sexualQuarantine(): SexualQuarantine {
    return this.sexualEngine ??= new SexualQuarantine(this.state.storage, createQuarantineIO(this.quarantineEnv));
  }

  // Only reached through the Worker's authenticated report-watcher proxy.
  private async handleSexualQuarantine(request: Request, path: string): Promise<Response> {
    const [, , eventId, suffix] = path.split('/');
    const headers = { 'Cache-Control': 'private, no-store' };
    const q = this.sexualQuarantine();
    if (!eventId && request.method === 'GET') {
      const cursor = new URL(request.url).searchParams.get('cursor') ?? undefined;
      if (cursor !== undefined && !/^sexual-review-v3:[01]:[0-9]{16}:[0-9a-f]{64}$/.test(cursor)) {
        return Response.json({ error: 'Invalid review queue cursor' }, { status: 400, headers });
      }
      return Response.json(await q.listPage(cursor), { headers });
    }
    if (!isLowerHex64(eventId)) return Response.json({ error: 'Invalid event ID' }, { status: 400, headers });
    if (request.method === 'GET') {
      const c = await q.get(eventId);
      return Response.json(suffix === 'history' ? await q.history(eventId) : c || { error: 'Case not found' }, { status: c ? 200 : 404, headers });
    }
    if (request.method !== 'POST' || suffix) return Response.json({ error: 'Method not allowed' }, { status: 405, headers });
    let input: { revision?: unknown; decision?: unknown; actor?: unknown; reason?: unknown };
    try { input = await request.json(); } catch { return Response.json({ error: 'Invalid JSON' }, { status: 400, headers }); }
    if (!Number.isSafeInteger(input.revision) || (input.decision !== 'restore' && input.decision !== 'remove')
      || typeof input.actor !== 'string' || !input.actor.trim() || input.actor.trim() === 'auto' || input.actor.length > 200
      || typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 2000) {
      return Response.json({ error: 'Revision, decision, reviewer and reason are required' }, { status: 400, headers });
    }
    const { revision, decision, actor, reason } = input;
    try {
      await q.decide(eventId, revision as number, decision as 'restore' | 'remove', actor as string, reason as string);
    } catch (error) {
      return error instanceof QuarantineConflict
        ? Response.json({ error: 'Case revision conflict' }, { status: 409, headers })
        : Response.json({ error: 'Could not save the decision; retry' }, { status: 500, headers });
    }
    // decide() durably saved intent and its due-work index. Await the alarm
    // before acknowledging it; enforcement and delivery run on that alarm,
    // outside the HTTP client's timeout and without unawaited background work.
    await this.scheduleHealthCheck();
    return Response.json(await q.get(eventId), { status: 202, headers });
  }
}
