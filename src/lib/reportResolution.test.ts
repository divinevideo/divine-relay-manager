import { describe, it, expect } from 'vitest';
import {
  consolidatedHandling,
  consolidatedStatus,
  datedHandling,
  bannedAuthor,
  handledBeforeBanText,
  isBanDecision,
  keptByAgeReview,
  newestReport,
  confirmedAutoHideTargets,
  queueResolution,
  reportHandling,
  reportHandlingStatus,
  type HandlingContext,
} from './reportResolution';
import {
  handlingKeyOf,
  REOPENED_ACTION,
  versionedHandling,
  versionPairsOf,
  type HandlingEntry,
  type HandlingRow,
} from '../../shared/handling';

const AUTHOR = 'a'.repeat(64);
const EVENT = 'e'.repeat(64);
const banned = new Set([AUTHOR]);

describe('bannedAuthor', () => {
  it('names the author of an event report when the author is in the banned set', () => {
    const report = { target: { type: 'event' as const, value: EVENT }, authorPubkey: AUTHOR };
    expect(bannedAuthor(report, banned)).toBe(AUTHOR);
  });

  it('cross-resolves case-insensitively when the p-tag author is uppercase', () => {
    const report = { target: { type: 'event' as const, value: EVENT }, authorPubkey: AUTHOR.toUpperCase() };
    expect(bannedAuthor(report, banned)).toBe(AUTHOR);
  });

  it('names no one for an event report whose author is not banned', () => {
    const report = { target: { type: 'event' as const, value: EVENT }, authorPubkey: 'c'.repeat(64) };
    expect(bannedAuthor(report, banned)).toBeUndefined();
  });

  it('names no one when the event report has no known author', () => {
    const report = { target: { type: 'event' as const, value: EVENT }, authorPubkey: undefined };
    expect(bannedAuthor(report, banned)).toBeUndefined();
  });

  it('does not apply to a pubkey-target report', () => {
    const report = { target: { type: 'pubkey' as const, value: AUTHOR }, authorPubkey: AUTHOR };
    expect(bannedAuthor(report, banned)).toBeUndefined();
  });

  it('does not lowercase the relay side: an uppercase ban entry never banned the account', () => {
    const report = { target: { type: 'event' as const, value: EVENT }, authorPubkey: AUTHOR };
    expect(bannedAuthor(report, new Set([AUTHOR.toUpperCase()]))).toBeUndefined();
  });
});

// The dated rule (#324): a report counts as handled only when a person handled
// its target after it arrived. Times are unix seconds.
const PROFILE = 'b'.repeat(64);
const REPORT_ID = 'f'.repeat(64);
const MODERATOR = 'c'.repeat(64);

function entry(handledAt: number | null): HandlingEntry {
  return { handledAt, history: [{ action: 'ban_user', at: handledAt }] };
}

function ctxWith(overrides: Partial<HandlingContext> = {}): HandlingContext {
  return {
    handling: new Map(),
    arrivals: new Map(),
    bannedPubkeys: new Set(),
    bannedEvents: new Set(),
    logged: new Set(),
    ...overrides,
  };
}

const eventReport = (created_at: number, authorPubkey?: string) => ({
  id: REPORT_ID,
  created_at,
  target: { type: 'event' as const, value: EVENT },
  authorPubkey,
});
const profileReport = (created_at: number) => ({
  id: REPORT_ID,
  created_at,
  target: { type: 'pubkey' as const, value: PROFILE },
});

describe('reportHandlingStatus', () => {
  it('is new when nothing handled the target', () => {
    expect(reportHandlingStatus(profileReport(150), ctxWith())).toBe('new');
  });

  it('compares the report with its target handling, strictly before', () => {
    const ctx = ctxWith({ handling: new Map([[`pubkey:${PROFILE}`, entry(100)]]) });
    expect(reportHandlingStatus(profileReport(50), ctx)).toBe('handled');
    expect(reportHandlingStatus(profileReport(150), ctx)).toBe('handled_before');
    // Same second: shown, not presumed covered.
    expect(reportHandlingStatus(profileReport(100), ctx)).toBe('handled_before');
  });

  it('keeps an undated handling handled for good', () => {
    const ctx = ctxWith({ handling: new Map([[`pubkey:${PROFILE}`, entry(null)]]) });
    expect(reportHandlingStatus(profileReport(10_000), ctx)).toBe('handled');
  });

  it('compares by arrival time when the watcher saw the report arrive', () => {
    const ctx = ctxWith({
      handling: new Map([[`pubkey:${PROFILE}`, entry(100)]]),
      arrivals: new Map([[REPORT_ID, 150]]),
    });
    // Backdated to 50, but it arrived at 150, after the handling.
    expect(reportHandlingStatus(profileReport(50), ctx)).toBe('handled_before');
  });

  it('counts a relay-banned account with no dated handling as handled', () => {
    const ctx = ctxWith({ bannedPubkeys: new Set([PROFILE]) });
    expect(reportHandlingStatus(profileReport(10_000), ctx)).toBe('handled');
  });

  it('counts a relay-banned post with no dated handling as handled', () => {
    const ctx = ctxWith({ bannedEvents: new Set([EVENT]) });
    expect(reportHandlingStatus(eventReport(10_000), ctx)).toBe('handled');
  });

  it('compares a relay-banned target with its dated handling when it has one', () => {
    const ctx = ctxWith({
      bannedPubkeys: new Set([PROFILE]),
      handling: new Map([[`pubkey:${PROFILE}`, entry(100)]]),
    });
    expect(reportHandlingStatus(profileReport(150), ctx)).toBe('handled_before');
    expect(reportHandlingStatus(profileReport(50), ctx)).toBe('handled');
  });

  it('matches a relay ban only as the relay lists it', () => {
    const ctx = ctxWith({ bannedPubkeys: new Set([PROFILE.toUpperCase()]) });
    expect(reportHandlingStatus(profileReport(150), ctx)).toBe('new');
  });

  describe('a post whose author is relay-banned (spec decision 3)', () => {
    it("compares with the author's dated ban", () => {
      const ctx = ctxWith({
        bannedPubkeys: new Set([AUTHOR]),
        handling: new Map([[`pubkey:${AUTHOR}`, entry(100)]]),
      });
      expect(reportHandlingStatus(eventReport(150, AUTHOR), ctx)).toBe('handled_before');
      expect(reportHandlingStatus(eventReport(50, AUTHOR), ctx)).toBe('handled');
    });

    it('is handled when the ban has no date', () => {
      const ctx = ctxWith({ bannedPubkeys: new Set([AUTHOR]) });
      expect(reportHandlingStatus(eventReport(150, AUTHOR), ctx)).toBe('handled');
    });

    it('lowercases the author the report names', () => {
      const ctx = ctxWith({
        bannedPubkeys: new Set([AUTHOR]),
        handling: new Map([[`pubkey:${AUTHOR}`, entry(100)]]),
      });
      expect(reportHandlingStatus(eventReport(150, AUTHOR.toUpperCase()), ctx)).toBe('handled_before');
      expect(reportHandlingStatus(eventReport(50, AUTHOR.toUpperCase()), ctx)).toBe('handled');
    });

    it("is handled when the author's ban came after the report, though the post's own handling did not", () => {
      const ctx = ctxWith({
        bannedPubkeys: new Set([AUTHOR]),
        handling: new Map([[`event:${EVENT}`, entry(100)], [`pubkey:${AUTHOR}`, entry(200)]]),
      });
      expect(reportHandlingStatus(eventReport(150, AUTHOR), ctx)).toBe('handled');
    });

    it("is handled when the post's own handling came after the report", () => {
      const ctx = ctxWith({
        bannedPubkeys: new Set([AUTHOR]),
        handling: new Map([[`event:${EVENT}`, entry(200)], [`pubkey:${AUTHOR}`, entry(100)]]),
      });
      expect(reportHandlingStatus(eventReport(150, AUTHOR), ctx)).toBe('handled');
    });

    it('is handled before when both handlings predate the report', () => {
      const ctx = ctxWith({
        bannedPubkeys: new Set([AUTHOR]),
        handling: new Map([[`event:${EVENT}`, entry(100)], [`pubkey:${AUTHOR}`, entry(120)]]),
      });
      expect(reportHandlingStatus(eventReport(150, AUTHOR), ctx)).toBe('handled_before');
    });

    it('does not consult the author when the author is not relay-banned', () => {
      const ctx = ctxWith({ handling: new Map([[`pubkey:${AUTHOR}`, entry(200)]]) });
      expect(reportHandlingStatus(eventReport(150, AUTHOR), ctx)).toBe('new');
    });

    it('does not cross-resolve an account report: its own entry decides', () => {
      const ctx = ctxWith({ bannedPubkeys: new Set([AUTHOR]), handling: new Map([[`pubkey:${AUTHOR}`, entry(100)]]) });
      expect(reportHandlingStatus(
        { id: REPORT_ID, created_at: 150, target: { type: 'pubkey', value: AUTHOR }, authorPubkey: AUTHOR },
        ctx,
      )).toBe('handled_before');
    });
  });
});

describe('consolidatedStatus', () => {
  const group = (times: number[]) => ({
    target: { type: 'pubkey' as const, value: PROFILE },
    reports: times.map((created_at, i) => ({ id: String(i).repeat(64), created_at })),
  });
  const ctx = ctxWith({ handling: new Map([[`pubkey:${PROFILE}`, entry(100)]]) });

  it('is handled_before when any report is', () => {
    expect(consolidatedStatus(group([50, 150]), ctx)).toBe('handled_before');
  });

  it('is handled when every report is', () => {
    expect(consolidatedStatus(group([20, 50]), ctx)).toBe('handled');
  });

  it('is new when the target has no handling', () => {
    expect(consolidatedStatus(group([20, 50]), ctxWith())).toBe('new');
  });
});

// The pane lists the history of the handling a report came after (#324), so
// it must be the entry the status was read against, not one looked up again.
describe('reportHandling', () => {
  const own: HandlingEntry = { handledAt: 100, history: [{ action: 'reviewed', at: 100 }] };
  const authors: HandlingEntry = { handledAt: 120, history: [{ action: 'ban_user', at: 120 }] };

  it("carries the target's own entry for a report that came after it", () => {
    const ctx = ctxWith({ handling: new Map([[`pubkey:${PROFILE}`, own]]) });
    expect(reportHandling(profileReport(150), ctx)).toEqual({ status: 'handled_before', entry: own, via: 'own' });
  });

  it('carries no entry for a handled or a new report', () => {
    const ctx = ctxWith({ handling: new Map([[`pubkey:${PROFILE}`, own]]) });
    expect(reportHandling(profileReport(50), ctx)).toEqual({ status: 'handled' });
    expect(reportHandling(profileReport(150), ctxWith())).toEqual({ status: 'new' });
  });

  it("carries the banned author's entry for a post with none of its own", () => {
    const ctx = ctxWith({ bannedPubkeys: new Set([AUTHOR]), handling: new Map([[`pubkey:${AUTHOR}`, authors]]) });
    expect(reportHandling(eventReport(150, AUTHOR), ctx)).toEqual({
      status: 'handled_before',
      entry: authors,
      via: 'author',
      ban: { kind: 'author', since: 120 },
    });
  });

  it("keeps the post's own entry when the author's ban predates the report too", () => {
    const ctx = ctxWith({
      bannedPubkeys: new Set([AUTHOR]),
      handling: new Map([[`event:${EVENT}`, own], [`pubkey:${AUTHOR}`, authors]]),
    });
    // The author is still banned, and the report came after that ban too, so
    // it carries the author's ban (spec decision 3) beside the post's history.
    expect(reportHandling(eventReport(150, AUTHOR), ctx)).toEqual({
      status: 'handled_before',
      entry: own,
      via: 'own',
      ban: { kind: 'author', since: 120 },
    });
  });

  // Spec decision 5: a banned account's newer reports show, labelled with
  // the ban's date from the decision log.
  it('carries the ban of a relay-banned account, dated by its latest dated ban decision', () => {
    const banned: HandlingEntry = {
      handledAt: 130,
      history: [
        { action: 'reviewed', at: 130 },
        { action: 'ban_user', at: 120 },
        { action: 'unban_user', at: 110 },
        { action: 'ban', at: 100 },
        { action: 'ban_user', at: null },
      ],
    };
    const ctx = ctxWith({ bannedPubkeys: new Set([PROFILE]), handling: new Map([[`pubkey:${PROFILE}`, banned]]) });
    expect(reportHandling(profileReport(150), ctx)).toEqual({
      status: 'handled_before',
      entry: banned,
      via: 'own',
      ban: { kind: 'account', since: 120 },
    });
  });

  it('dates a ban the decision log holds no dated ban for as unknown', () => {
    // The relay lists the ban; the log has only an undated ban row for it.
    const undatedBan: HandlingEntry = { handledAt: 100, history: [{ action: 'reviewed', at: 100 }, { action: 'ban_user', at: null }] };
    const ctx = ctxWith({ bannedPubkeys: new Set([PROFILE]), handling: new Map([[`pubkey:${PROFILE}`, undatedBan]]) });
    expect(reportHandling(profileReport(150), ctx).ban).toEqual({ kind: 'account', since: null });
  });

  // Some ban paths (EventDetail, Labels) write no decision row. An account
  // unbanned after its latest ban row and banned again that way is banned
  // now, but not since that row's date, so the date is unknown.
  it('dates the ban as unknown when an unban is newer than the latest ban row', () => {
    const rebanned: HandlingEntry = {
      handledAt: 130,
      history: [
        { action: 'reviewed', at: 130 },
        { action: 'unban_user', at: 125 },
        { action: 'ban_user', at: 120 },
      ],
    };
    const ctx = ctxWith({ bannedPubkeys: new Set([PROFILE]), handling: new Map([[`pubkey:${PROFILE}`, rebanned]]) });
    expect(reportHandling(profileReport(150), ctx).ban).toEqual({ kind: 'account', since: null });

    const authorCtx = ctxWith({ bannedPubkeys: new Set([AUTHOR]), handling: new Map([[`pubkey:${AUTHOR}`, rebanned]]) });
    expect(reportHandling(eventReport(150, AUTHOR), authorCtx).ban).toEqual({ kind: 'author', since: null });
  });

  it('carries no ban for an account the relay does not list', () => {
    const ctx = ctxWith({ handling: new Map([[`pubkey:${PROFILE}`, authors]]) });
    expect(reportHandling(profileReport(150), ctx).ban).toBeUndefined();
  });

  it('agrees with reportHandlingStatus', () => {
    const ctx = ctxWith({ handling: new Map([[`pubkey:${PROFILE}`, own]]) });
    for (const t of [50, 100, 150]) {
      expect(reportHandling(profileReport(t), ctx).status).toBe(reportHandlingStatus(profileReport(t), ctx));
    }
  });
});

// Auto-hide bans posts on the relay, and a moderator's Confirm hide leaves the
// ban in place with only an auto_hide_confirmed row. That confirm dates the
// ban: reports before it stay handled, later ones are handled before.
describe('a relay-banned post whose auto-hide a person confirmed', () => {
  const confirmed = (at: number | null) => new Map([[`event:${EVENT}`, at]]);

  it('keeps reports from before the confirm handled and shows later ones as handled before', () => {
    const ctx = ctxWith({ bannedEvents: new Set([EVENT]), confirmedAutoHide: confirmed(100) });
    expect(reportHandlingStatus(eventReport(50), ctx)).toBe('handled');
    expect(reportHandlingStatus(eventReport(150), ctx)).toBe('handled_before');
    // Same second: shown, not presumed covered.
    expect(reportHandlingStatus(eventReport(100), ctx)).toBe('handled_before');
  });

  it('carries the confirm as the history a later report came after', () => {
    const ctx = ctxWith({ bannedEvents: new Set([EVENT]), confirmedAutoHide: confirmed(100) });
    expect(reportHandling(eventReport(150), ctx)).toEqual({
      status: 'handled_before',
      entry: { handledAt: 100, history: [{ action: 'auto_hide_confirmed', at: 100 }] },
      via: 'own',
    });
  });

  it('does not count a confirm on a post the relay no longer bans', () => {
    // A restored post is not banned; the confirm alone is not handling.
    const ctx = ctxWith({ confirmedAutoHide: confirmed(100) });
    expect(reportHandlingStatus(eventReport(50), ctx)).toBe('new');
  });

  it('keeps an undated confirm on a banned post handled for good, as an undated ban', () => {
    const ctx = ctxWith({ bannedEvents: new Set([EVENT]), confirmedAutoHide: confirmed(null) });
    expect(reportHandlingStatus(eventReport(10_000), ctx)).toBe('handled');
  });

  it("dates the ban by the later of the confirm and the post's own handling", () => {
    const own: HandlingEntry = { handledAt: 80, history: [{ action: 'reviewed', at: 80 }] };
    const ctx = ctxWith({
      bannedEvents: new Set([EVENT]),
      handling: new Map([[`event:${EVENT}`, own]]),
      logged: new Set([`event:${EVENT}`]),
      confirmedAutoHide: confirmed(100),
    });
    expect(reportHandlingStatus(eventReport(90), ctx)).toBe('handled');
    expect(reportHandling(eventReport(150), ctx)).toEqual({
      status: 'handled_before',
      entry: {
        handledAt: 100,
        history: [{ action: 'auto_hide_confirmed', at: 100 }, { action: 'reviewed', at: 80 }],
      },
      via: 'own',
    });
  });

  it("leaves the post's own handling alone when it is later than the confirm", () => {
    const own: HandlingEntry = { handledAt: 200, history: [{ action: 'reviewed', at: 200 }] };
    const ctx = ctxWith({
      bannedEvents: new Set([EVENT]),
      handling: new Map([[`event:${EVENT}`, own]]),
      logged: new Set([`event:${EVENT}`]),
      confirmedAutoHide: confirmed(100),
    });
    expect(reportHandlingStatus(eventReport(150), ctx)).toBe('handled');
    expect(reportHandlingStatus(eventReport(250), ctx)).toBe('handled_before');
  });

  it('answers a report on a reopened post only through a confirm after the reopen', () => {
    // The reopen put the post in `logged`; confirmedAutoHideTargets drops a
    // confirm before the reopen, so with none left the report is new.
    const ctx = ctxWith({ bannedEvents: new Set([EVENT]), logged: new Set([`event:${EVENT}`]) });
    expect(reportHandlingStatus(eventReport(50), ctx)).toBe('new');
    const after = ctxWith({
      bannedEvents: new Set([EVENT]),
      logged: new Set([`event:${EVENT}`]),
      confirmedAutoHide: confirmed(300),
    });
    expect(reportHandlingStatus(eventReport(250), after)).toBe('handled');
  });
});

describe('confirmedAutoHideTargets', () => {
  const key = `event:${EVENT}`;
  const row = (action: string, at: number | null) => ({ target_type: 'event', target_id: EVENT, action, at });

  it('dates a post by its latest confirm, and only by confirms', () => {
    const states = [row('auto_hide_confirmed', 100), row('auto_hide_confirmed', 300), row('auto_hide_restored', 400), row('auto_hidden', 500)];
    expect(confirmedAutoHideTargets(states).get(key)).toBe(300);
    expect(confirmedAutoHideTargets([row('auto_hide_restored', 100)]).has(key)).toBe(false);
  });

  it('drops a confirm a later reopen cancelled', () => {
    const states = [row('auto_hide_confirmed', 100)];
    expect(confirmedAutoHideTargets(states, [row(REOPENED_ACTION, 150)]).has(key)).toBe(false);
    expect(confirmedAutoHideTargets(states, [row(REOPENED_ACTION, 50)]).get(key)).toBe(100);
  });

  it('reads an undated confirm as null', () => {
    expect(confirmedAutoHideTargets([row('auto_hide_confirmed', null)]).get(key)).toBeNull();
  });
});

describe('consolidatedHandling', () => {
  const own: HandlingEntry = { handledAt: 100, history: [{ action: 'reviewed', at: 100 }] };
  const group = (times: number[]) => ({
    target: { type: 'pubkey' as const, value: PROFILE },
    reports: times.map((created_at, i) => ({ id: String(i).repeat(64), created_at })),
  });
  const ctx = ctxWith({ handling: new Map([[`pubkey:${PROFILE}`, own]]) });

  it('carries the entry of the report no one has answered', () => {
    expect(consolidatedHandling(group([50, 150]), ctx)).toEqual({ status: 'handled_before', entry: own, via: 'own' });
  });

  it('carries no entry when every report is handled', () => {
    expect(consolidatedHandling(group([20, 50]), ctx)).toEqual({ status: 'handled' });
  });
});

describe('newestReport', () => {
  const report = (id: string, created_at: number) => ({ id: id.repeat(64), created_at });

  it('picks the report that arrived last, not the one with the largest created_at', () => {
    const futureStamped = report('1', 1000);
    const newer = report('2', 200);
    const arrivals = new Map([[futureStamped.id, 100]]);
    expect(newestReport({ reports: [futureStamped, newer], latestReport: futureStamped }, arrivals)).toBe(newer);
  });

  it('compares reports with no arrival by created_at, and keeps latestReport on a tie', () => {
    const a = report('1', 300);
    const b = report('2', 300);
    const older = report('3', 100);
    expect(newestReport({ reports: [older, a, b], latestReport: b }, new Map())).toBe(b);
  });
});

describe('isBanDecision', () => {
  it('reads the account bans the decision log records', () => {
    expect(isBanDecision('ban_user')).toBe(true);
    expect(isBanDecision('ban')).toBe(true);
    expect(isBanDecision('unban_user')).toBe(false);
    expect(isBanDecision('ban_event')).toBe(false);
    expect(isBanDecision('suspend_user')).toBe(false);
  });
});

describe('handledBeforeBanText', () => {
  const day = (at: number) => new Date(at * 1000).toLocaleDateString();
  it('names the ban and its date', () => {
    expect(handledBeforeBanText({ kind: 'account', since: 1751000000 })).toBe(`Banned since ${day(1751000000)}`);
    expect(handledBeforeBanText({ kind: 'author', since: 1751000000 })).toBe(`Author banned since ${day(1751000000)}`);
  });
  it('says the date is unknown when the log has none', () => {
    expect(handledBeforeBanText({ kind: 'account', since: null })).toBe('Banned, date unknown');
    expect(handledBeforeBanText({ kind: 'author', since: null })).toBe('Author banned, date unknown');
  });
});

describe('queueResolution', () => {
  const base = {
    arrivals: new Map<string, number>(),
    bannedPubkeys: new Set<string>(),
    bannedEvents: new Set<string>(),
  };
  const report = { id: REPORT_ID, created_at: 150, target: { type: 'pubkey' as const, value: PROFILE } };
  // The screen's two steps in one: the handling map, then the rule.
  const resolve = ({ handlingRows, labelTargets, ...rest }: typeof base & {
    handlingRows: HandlingRow[];
    labelTargets: { type: 'event' | 'pubkey'; value: string; at: number }[];
  }) => queueResolution({ ...rest, dated: datedHandling(handlingRows, labelTargets) });

  it('applies the dated rule when the worker sends handling rows and dated labels', () => {
    const resolution = resolve({
      ...base,
      handlingRows: [{ target_type: 'pubkey', target_id: PROFILE, action: 'ban_user', moderator_pubkey: MODERATOR, at: 100 }],
      labelTargets: [],
    });
    expect(reportHandlingStatus(report, resolution)).toBe('handled_before');
    expect(reportHandlingStatus({ ...report, created_at: 50 }, resolution)).toBe('handled');
    expect(consolidatedStatus({ ...report, reports: [{ ...report, created_at: 50 }, report] }, resolution))
      .toBe('handled_before');
  });

  it('lets a later reopen cancel a resolution label', () => {
    const resolution = resolve({
      ...base,
      handlingRows: [{ target_type: 'pubkey', target_id: PROFILE, action: REOPENED_ACTION, moderator_pubkey: MODERATOR, at: 200 }],
      labelTargets: [{ type: 'pubkey', value: PROFILE, at: 100 }],
    });
    expect(reportHandlingStatus(report, resolution)).toBe('new');
  });

  it('does not count a target only automation touched (#332)', () => {
    const resolution = resolve({
      ...base,
      handlingRows: [{ target_type: 'pubkey', target_id: PROFILE, action: 'age_review_case_created', moderator_pubkey: 'auto', at: 100 }],
      labelTargets: [],
    });
    expect(reportHandlingStatus(report, resolution)).toBe('new');
    expect(reportHandlingStatus({ ...report, created_at: 50 }, resolution)).toBe('new');
  });

  it('compares by the arrivals it is given', () => {
    const resolution = resolve({
      ...base,
      arrivals: new Map([[REPORT_ID, 150]]),
      handlingRows: [{ target_type: 'pubkey', target_id: PROFILE, action: 'ban_user', moderator_pubkey: MODERATOR, at: 100 }],
      labelTargets: [],
    });
    expect(reportHandlingStatus({ ...report, created_at: 50 }, resolution)).toBe('handled_before');
  });

  it('passes the relay ban lists to the dated rule', () => {
    const resolution = resolve({
      ...base,
      bannedPubkeys: new Set([PROFILE]),
      handlingRows: [],
      labelTargets: [],
    });
    expect(reportHandlingStatus(report, resolution)).toBe('handled');
  });

  // A relay ban counts as undated only when the decision log has no dated row
  // for it (spec: "until a dated human decision exists"). After a Reopen, the
  // ban's own dated row is superseded, so the ban no longer hides anything:
  // Reopen must never make a report less visible.
  describe('a relay ban the decision log dates, then a reopen', () => {
    const banThenReopen = (pubkey: string): HandlingRow[] => [
      { target_type: 'pubkey', target_id: pubkey, action: 'ban_user', moderator_pubkey: MODERATOR, at: 100 },
      { target_type: 'pubkey', target_id: pubkey, action: REOPENED_ACTION, moderator_pubkey: MODERATOR, at: 200 },
    ];

    it('shows a report on the reopened account as new, though the relay still lists the ban', () => {
      const resolution = resolve({
        ...base,
        bannedPubkeys: new Set([PROFILE]),
        handlingRows: banThenReopen(PROFILE),
        labelTargets: [],
      });
      expect(reportHandlingStatus(report, resolution)).toBe('new');
      // Before the reopen, the same report was handled before the ban.
      const beforeReopen = resolve({
        ...base,
        bannedPubkeys: new Set([PROFILE]),
        handlingRows: banThenReopen(PROFILE).slice(0, 1),
        labelTargets: [],
      });
      expect(reportHandlingStatus(report, beforeReopen)).toBe('handled_before');
    });

    it("shows a report on a post by the reopened, relay-banned author as new", () => {
      const resolution = resolve({
        ...base,
        bannedPubkeys: new Set([AUTHOR]),
        handlingRows: banThenReopen(AUTHOR),
        labelTargets: [],
      });
      expect(reportHandlingStatus(eventReport(150, AUTHOR), resolution)).toBe('new');
    });

    it('still hides a report under a ban the decision log has no row for', () => {
      const resolution = resolve({
        ...base,
        bannedPubkeys: new Set([PROFILE, AUTHOR]),
        // Rows for other targets only.
        handlingRows: banThenReopen('9'.repeat(64)),
        labelTargets: [],
      });
      expect(reportHandlingStatus(report, resolution)).toBe('handled');
      expect(reportHandlingStatus(eventReport(150, AUTHOR), resolution)).toBe('handled');
    });

    it('lets a reopened post report still be answered by its own later handling', () => {
      const resolution = resolve({
        ...base,
        bannedPubkeys: new Set([AUTHOR]),
        handlingRows: [
          ...banThenReopen(AUTHOR),
          { target_type: 'event', target_id: EVENT, action: 'delete_event', moderator_pubkey: MODERATOR, at: 300 },
        ],
        labelTargets: [],
      });
      expect(reportHandlingStatus(eventReport(150, AUTHOR), resolution)).toBe('handled');
    });
  });
});

describe('datedHandling', () => {
  it('logs every target with a reopen or a dated human row, and no other', () => {
    const dated = datedHandling([
      { target_type: 'pubkey', target_id: PROFILE, action: REOPENED_ACTION, moderator_pubkey: MODERATOR, at: 200 },
      { target_type: 'event', target_id: EVENT, action: 'delete_event', moderator_pubkey: MODERATOR, at: 100 },
      // Undated: the ban predates the log's dates, so it stays undated.
      { target_type: 'pubkey', target_id: AUTHOR, action: 'ban_user', moderator_pubkey: MODERATOR, at: null },
      // Automation is not a person's decision.
      { target_type: 'pubkey', target_id: 'c'.repeat(64), action: 'age_review_case_created', moderator_pubkey: 'auto', at: 100 },
    ], []);
    expect([...dated.logged].sort()).toEqual([`event:${EVENT}`, `pubkey:${PROFILE}`].sort());
  });
});

// A list reported by its address: reports on two versions group together.
describe('series (list address) groups', () => {
  const OWNER = '1'.repeat(64);
  const ADDRESS = `30005:${OWNER}:series-one`;
  const V1 = '2'.repeat(64);
  const V2 = '3'.repeat(64);
  const mod = 'd'.repeat(64);
  const tags = (version: string) => [['e', version], ['a', ADDRESS], ['p', OWNER]];
  const rep = (id: string, version: string, created_at: number) => ({ id, created_at, tags: tags(version) });
  const R_V1 = rep('a1'.repeat(32), V1, 100);
  const R_V2 = rep('a2'.repeat(32), V2, 300);
  const group = (reports: { id: string; created_at: number; tags: string[][] }[], authorPubkey?: string) => ({
    target: { type: 'address' as const, value: ADDRESS },
    authorPubkey,
    reports,
  });
  const rowOf = (target_type: string, target_id: string, action: string, at: number): HandlingRow =>
    ({ target_type, target_id, action, at, moderator_pubkey: mod });
  const ctxFor = (
    rows: HandlingRow[],
    reports: { tags: string[][] }[],
    extra: { bannedPubkeys?: Set<string>; bannedEvents?: Set<string> } = {},
  ) => queueResolution({
    dated: datedHandling(rows, []),
    versioned: versionedHandling(rows, [], versionPairsOf(reports)),
    arrivals: new Map(),
    bannedPubkeys: extra.bannedPubkeys ?? new Set(),
    bannedEvents: extra.bannedEvents ?? new Set(),
  });
  // consolidatedHandling reads each report's handling key from its tags.
  const verdict = (reports: typeof R_V1[], rows: HandlingRow[], authorPubkey?: string, extra = {}) =>
    consolidatedHandling(group(reports, authorPubkey), ctxFor(rows, reports, extra));

  it('a series group is handled by an address decision after all its reports', () => {
    const rows = [rowOf('address', ADDRESS, 'dismissed', 500)];
    expect(verdict([R_V1, R_V2], rows).status).toBe('handled');
  });

  it("an old decision on one version answers only that version's report", () => {
    const rows = [rowOf('event', V1, 'dismissed', 500)];
    expect(verdict([R_V1], rows).status).toBe('handled');
    expect(verdict([R_V1, R_V2], rows).status).toBe('new');
  });

  it('Reopen on the address brings back a report an old version decision handled', () => {
    const rows = [rowOf('event', V1, 'dismissed', 500), rowOf('address', ADDRESS, REOPENED_ACTION, 600)];
    expect(verdict([R_V1], rows).status).toBe('new');
  });

  it('a series by a relay-banned author stays handled', () => {
    const v = verdict([R_V1, R_V2], [], OWNER, { bannedPubkeys: new Set([OWNER]) });
    expect(v.status).toBe('handled');
  });

  it('a relay ban on a series version does not handle the address group', () => {
    const v = verdict([R_V1], [], undefined, { bannedEvents: new Set([ADDRESS, V1]) });
    expect(v.status).toBe('new');
  });

  it('keys a report with a version pair by that pair and one without by the address', () => {
    expect(handlingKeyOf(R_V1)).not.toBe(`address:${ADDRESS}`);
    expect(handlingKeyOf({ tags: [['a', ADDRESS], ['p', OWNER]] })).toBe(`address:${ADDRESS}`);
  });
});

// An under-16 report is about the account, but usually names a post. A person's
// age-review decision on the account (restrict, clear, deny) answers every
// under-16 report on the account or its posts filed before it. It answers no
// other report: those rows are not handling in themselves.
describe("under-16 reports and the account's age-review decision", () => {
  const UNDERAGE_TAGS = [['e', EVENT, 'other'], ['p', AUTHOR], ['l', 'NS-underageUser', 'social.nos.ontology']];
  const NUDITY_TAGS = [['e', EVENT, 'nudity'], ['p', AUTHOR]];
  const postReport = (created_at: number, tags: string[][] = UNDERAGE_TAGS) => ({ ...eventReport(created_at, AUTHOR), tags });
  const accountReport = (created_at: number, category: string) => ({
    id: REPORT_ID, created_at, target: { type: 'pubkey' as const, value: AUTHOR },
    tags: [['p', AUTHOR, 'other'], ['l', category, 'social.nos.ontology']],
  });
  const row = (action: string, at: number | null, target_type = 'pubkey', target_id = AUTHOR): HandlingRow =>
    ({ target_type, target_id, action, moderator_pubkey: MODERATOR, at });
  const ctxFrom = (rows: HandlingRow[]) => queueResolution({
    dated: datedHandling(rows, []), arrivals: new Map(), bannedPubkeys: new Set(), bannedEvents: new Set(),
  });

  it.each(['age_review_restricted', 'age_review_cleared', 'age_review_denied'])(
    "handles an under-16 report on a post filed before the author's %s decision", (action) => {
      expect(reportHandlingStatus(postReport(150), ctxFrom([row(action, 200)]))).toBe('handled');
    });

  it('handles an under-16 report on the account itself filed before the decision', () => {
    expect(reportHandlingStatus(accountReport(150, 'NS-underageUser'), ctxFrom([row('age_review_cleared', 200)]))).toBe('handled');
  });

  it('leaves an under-16 report filed after the decision new', () => {
    expect(reportHandlingStatus(postReport(250), ctxFrom([row('age_review_restricted', 200)]))).toBe('new');
  });

  // An age-review decision must not quietly answer a CSAM, child-safety or any
  // other report on the same account.
  it.each(['NS-csam', 'NS-harassment'])('keeps a %s report on the account new after an age-review decision', (category) => {
    expect(reportHandlingStatus(accountReport(150, category), ctxFrom([row('age_review_cleared', 200)]))).toBe('new');
  });

  it("keeps another kind of report on the author's post new", () => {
    expect(reportHandlingStatus(postReport(150, NUDITY_TAGS), ctxFrom([row('age_review_restricted', 200)]))).toBe('new');
  });

  it('stops counting the decision once the account was reopened after it', () => {
    const ctx = ctxFrom([row('age_review_restricted', 200), row(REOPENED_ACTION, 300)]);
    expect(reportHandlingStatus(postReport(150), ctx)).toBe('new');
  });

  // A decision or reopen row written with an upper-case pubkey still matches
  // the author the queue knows, which reportHandling compares in lower case.
  it('matches decision and reopen rows to the account whatever their case', () => {
    expect(reportHandlingStatus(postReport(150), ctxFrom([row('age_review_restricted', 200, 'pubkey', AUTHOR.toUpperCase())]))).toBe('handled');
    const reopened = ctxFrom([row('age_review_restricted', 200), row(REOPENED_ACTION, 300, 'pubkey', AUTHOR.toUpperCase())]);
    expect(reportHandlingStatus(postReport(150), reopened)).toBe('new');
  });

  it('counts a decision made after a reopen', () => {
    const ctx = ctxFrom([row(REOPENED_ACTION, 100), row('age_review_denied', 200)]);
    expect(reportHandlingStatus(postReport(150), ctx)).toBe('handled');
  });

  it("says a post report is kept by the age review, so the pane does not offer a Reopen that cannot bring it back", () => {
    expect(keptByAgeReview(postReport(150), ctxFrom([row('age_review_restricted', 200)]))).toBe(true);
  });

  // The post's own handling settles its status first, but reopening the post
  // would still leave the report handled by the age review.
  it("says a post report is kept by the age review when the post's own handling also answers it", () => {
    const ctx = ctxFrom([row('ban_event', 180, 'event', EVENT), row('age_review_restricted', 200)]);
    expect(reportHandlingStatus(postReport(150), ctx)).toBe('handled');
    expect(keptByAgeReview(postReport(150), ctx)).toBe(true);
  });

  it('does not say an account report is kept by the age review: reopening the account ends the decision', () => {
    expect(keptByAgeReview(accountReport(150, 'NS-underageUser'), ctxFrom([row('age_review_cleared', 200)]))).toBe(false);
  });

  it('does not say a report filed after the decision, or another kind of report, is kept by the age review', () => {
    const ctx = ctxFrom([row('age_review_restricted', 200)]);
    expect(keptByAgeReview(postReport(250), ctx)).toBe(false);
    expect(keptByAgeReview(postReport(150, NUDITY_TAGS), ctx)).toBe(false);
  });

  it('applies to each under-16 report in a group', () => {
    const group = {
      target: { type: 'event' as const, value: EVENT },
      authorPubkey: AUTHOR,
      reports: [{ id: 'r1', created_at: 100, tags: UNDERAGE_TAGS }, { id: 'r2', created_at: 150, tags: UNDERAGE_TAGS }],
    };
    expect(consolidatedStatus(group, ctxFrom([row('age_review_denied', 200)]))).toBe('handled');
  });
});
