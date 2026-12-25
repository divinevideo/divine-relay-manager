import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowUpRight, Bell, RefreshCw } from 'lucide-react';
import { Link } from 'react-router-dom';
import { MAX_SNAPSHOT_AGE, followUpLanes, FOLLOW_UP_PAGE_SIZE, type FollowUpLane, type FollowUpPage, publicBrief, readSnapshot, todayKeys, type TodayKey, type Incident, type Today } from '../../shared/today';
import { getTodayFollowUps, getToday, acknowledgeToday } from '@/lib/adminApi';
import { useDivineSession } from '@/hooks/useDivineSession';
import { Button } from './ui/button';

const lanes: Record<TodayKey, [string, string, string?]> = {
  sensitive: ['Sensitive review', 'Pending holds or unanswered safety signals. Check visibility first.', '/reports?view=sensitive'],
  urgent: ['Priority reports', 'High-priority signals in the index. Check both report views.', '/reports?view=priority'],
  quarantine: ['Quarantine', 'Open holds and pending decisions. Earliest review deadline shown.', '/sexual-quarantine'],
  ageDue: ['Age deadlines', 'Overdue, due within 48 hours or missing a reliable response clock. Check support replies.', '/age-review'],
  timers: ['Suspension follow-up', 'Due, lifting or needing login verification. Inspect conflicts even after a relay lift.', '/users'],
  privateHandoffs: ['Private handoffs', 'Intake still in progress or awaiting delivery. Check the downstream queue separately.'],
  later: ['New evidence', 'Reports after earlier handling. Compare against the previous decision.', '/reports?view=later'],
  reports: ['Report candidates', 'Review oldest first. Includes priority and previously handled targets.', '/reports?view=oldest'],
  ageReview: ['Active age cases', 'Includes upcoming deadlines and paused cases.', '/age-review'],
  notices: ['Notices to verify', 'Seven days of delivery issues plus restoration timers needing manual follow-up. Check before resending.'],
  bulkJobs: ['Bulk operations', 'Stalled jobs or problems recorded in the past seven days. Check the original job.'],
  tickets: ['Linked tickets', 'Locally open records. Check live replies and appeals in Zendesk.'],
};
const signalName = (signal: Incident['signal']) => signal === 'coverage' ? 'Missing sources'
  : signal === 'watcher' ? 'Report intake' : lanes[signal]?.[0] ?? 'Review needed';

function useToday(apiUrl: string) {
  const query = useQuery({
    queryKey: ['today', apiUrl], queryFn: () => getToday(apiUrl), enabled: !!apiUrl,
    staleTime: 30_000, refetchInterval: 60_000, retry: false,
  });
  const data = query.isError || query.isPaused ? undefined : query.data;
  const checkedAt = data?.checkedAt;
  const [, repaint] = useState(0);
  // Polling can stall with warm data offline. Expire both the page and
  // status link independently of the next network response.
  useEffect(() => {
    if (checkedAt == null) return;
    const remaining = checkedAt + MAX_SNAPSHOT_AGE + 1 - Date.now();
    if (remaining <= 0 || remaining > MAX_SNAPSHOT_AGE + 1) return;
    const timer = setTimeout(() => repaint(n => n + 1), remaining);
    return () => clearTimeout(timer);
  }, [checkedAt]);
  const brief = publicBrief(!data || data.stale ? null : readSnapshot(data), Date.now());
  return { query, data, brief };
}

export function TodayStatus({ apiUrl }: { apiUrl: string }) {
  const { query, data, brief } = useToday(apiUrl);
  const n = brief.metrics.sensitive?.count;
  const open = data?.alerts?.filter(item => item.acknowledgedAt === null).length;
  const warning = brief.stale || brief.watcher !== 'connected' || !data?.delivery?.primary || !data?.delivery?.backup
    || open === undefined || open > 0 || todayKeys.some(key => !brief.metrics[key]) || !!n;
  return (
    <Link to="/today" className={`flex items-center gap-1.5 text-sm font-medium rounded-md px-2 py-1 ${warning
      ? 'bg-amber-100 text-amber-950 dark:bg-amber-950 dark:text-amber-100' : 'bg-muted'}`}>
      <Bell className="h-4 w-4" aria-hidden />
      <span>Today · {query.isLoading ? 'Checking…' : brief.stale ? 'Check coverage'
        : (n ?? 'Unknown') + ' sensitive · ' + (open ?? '?') + ' unacknowledged'}</span>
    </Link>
  );
}

function IncidentList({ alerts, apiUrl }: { alerts: Incident[]; apiUrl: string }) {
  const client = useQueryClient();
  const { getModeratorToken } = useDivineSession();
  const action = useMutation({
    mutationFn: (id: string) => acknowledgeToday(apiUrl, id, { loginToken: getModeratorToken() }),
    onSettled: () => client.invalidateQueries({ queryKey: ['today', apiUrl] }),
    retry: false,
  });
  if (!alerts.length) return null;
  return <section className="space-y-2">
    <h3 className="font-semibold">Alerts</h3>
    <p className="text-sm text-muted-foreground">Acknowledge to pause reminders for up to four hours. A rising count alerts again. Its underlying work stays open. Sign in with Divine to acknowledge.</p>
    {action.isError && <p role="alert">Could not confirm acknowledgment. Check your sign-in and refresh.</p>}
    {alerts.map(item => (
      <div key={item.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3">
        <div>
          <strong className="text-sm">{signalName(item.signal)} · {item.count}</strong>
          <div className="text-xs text-muted-foreground">Since {new Date(item.openedAt).toLocaleString()} · Primary {item.primary} · Backup {item.backup}</div>
        </div>
        {item.acknowledgedAt !== null ? <span className="text-sm">Acknowledged {new Date(item.acknowledgedAt).toLocaleString()}</span>
          : <Button size="sm" variant="outline" disabled={action.isPending} onClick={() => action.mutate(item.id)}>
            Acknowledge<span className="sr-only"> {signalName(item.signal)}</span>
          </Button>}
      </div>
    ))}
  </section>;
}

function FollowUps({ lane, apiUrl }: { lane: FollowUpLane; apiUrl: string }) {
  const { getModeratorToken } = useDivineSession();
  const [page, setPage] = useState<FollowUpPage>();
  const [offset, setOffset] = useState(0);
  const [status, setStatus] = useState<'closed' | 'loading' | 'open' | 'error'>('closed');
  async function load(start: number) {
    setStatus('loading');
    setPage(undefined);
    try {
      const result = await getTodayFollowUps(apiUrl, lane, start, { loginToken: getModeratorToken() });
      setPage(result);
      setOffset(start);
      setStatus('open');
    } catch {
      setStatus('error');
    }
  }
  return <div className="mt-1 text-sm">
    {status === 'open'
      ? <button className="underline" onClick={() => { setPage(undefined); setStatus('closed'); }}>Close details</button>
      : <button className="underline" aria-label={lane === 'sensitive' ? 'Inspect open holds' : 'Inspect ' + lanes[lane][0]} disabled={status === 'loading'} onClick={() => load(0)}>
        {status === 'loading' ? 'Checking…' : lane === 'sensitive' ? 'Inspect open holds' : 'Inspect'}
      </button>}
    {status === 'error' && <p role="alert">Details unavailable. Check your Divine sign-in and try again.</p>}
    {page && <div>
      <p className="text-xs mt-1">Live records, oldest first. Verify current state before any retry.</p>
      {lane === 'sensitive' && <p className="text-xs mt-1">Holds only. If the report is missing, use the full target reference to verify the hold in the protected tools. Check unanswered signals separately in Pending review.</p>}
      {!page.rows.length && <p>No records on this page.</p>}
      <ul className="divide-y">{page.rows.map((row, i) => {
        const valid = (key: string | null) => key && /^[a-f0-9]{64}$/i.test(key);
        const href = valid(row.eventId) ? '/reports?event=' + row.eventId : valid(row.pubkey) ? '/users/' + row.pubkey : null;
        const label = [row.ref, row.state, lane !== 'sensitive' && href && (row.eventId || row.pubkey)?.slice(0, 10)].filter(Boolean).join(' · ');
        return <li key={i} className="py-2 break-all">
          {href ? <Link className="underline" to={href}>{label}</Link> : label}
          {row.at != null && <p className="text-xs">{new Date(row.at).toLocaleString()}</p>}
        </li>;
      })}</ul>
      <div className="flex gap-3">
        {offset > 0 && <button className="underline" onClick={() => load(offset - FOLLOW_UP_PAGE_SIZE)}>Previous</button>}
        {page.more && <button className="underline" onClick={() => load(offset + FOLLOW_UP_PAGE_SIZE)}>Next</button>}
      </div>
    </div>}
  </div>;
}

function Lane({ name, data, apiUrl }: { name: TodayKey; data: Today['metrics']; apiUrl: string }) {
  const followUp = followUpLanes.find(lane => lane === name);
  const { credentials, pubkey } = useDivineSession();
  // An authenticated session may have no resolved pubkey. Remount the
  // private panel on credential replacement without putting a token in a key.
  const sessionKey = useMemo(() => credentials ? crypto.randomUUID() : 'signed-out', [credentials]);
  const [title, description, href] = lanes[name];
  const metric = data[name];
  const time = metric?.oldestAt;
  const due = name === 'ageDue' || name === 'quarantine';
  return <li className="flex items-start justify-between gap-3 px-4 py-3">
    <div className="min-w-0">
      {href ? <Link className="inline-flex items-center gap-1 font-medium text-blue-700 hover:underline dark:text-blue-300" to={href}>
        {title}<ArrowUpRight className="h-4 w-4" aria-hidden />
      </Link> : <span className="font-medium">{title}</span>}
      <p className="text-sm text-muted-foreground">{description}</p>
      {time != null && <p className="text-xs mt-1">{due ? 'Earliest deadline' : 'Oldest'} · {new Date(time).toLocaleString()}</p>}
      {followUp && metric?.count !== 0 && <FollowUps key={[apiUrl, sessionKey, pubkey].join(':')} lane={followUp} apiUrl={apiUrl} />}
    </div>
    <span className="tabular-nums font-semibold">{metric?.count ?? 'Unknown'}</span>
  </li>;
}

export function TodayPage({ apiUrl }: { apiUrl: string }) {
  const { query, data, brief } = useToday(apiUrl);
  const [copy, setCopy] = useState('');
  async function copyBrief() {
    // Revalidate at click time. Never serialize admin data or case references.
    const safe = publicBrief(readSnapshot(brief), Date.now());
    if (safe.stale) return setCopy('Refresh before copying.');
    try {
      await navigator.clipboard.writeText([
        'Prepare a short moderation checklist for a human. Flag missing sources and urgent work first.',
        'Counts overlap. Reports are candidates. Check private reviews and live appeals separately.',
        'Times are UTC epoch milliseconds. Do not infer a violation, take actions or ask for case data.',
        JSON.stringify(safe),
      ].join('\n'));
      setCopy('Aggregate brief copied.');
    } catch {
      setCopy('Clipboard unavailable.');
    }
  }
  const groups: [string, TodayKey[]][] = [
    ['Check first', ['sensitive', 'urgent', 'quarantine', 'ageDue', 'timers', 'privateHandoffs']],
    ['Decisions', ['later', 'reports', 'ageReview']],
    ['Verify outcomes', ['notices', 'bulkJobs', 'tickets']],
  ];
  const unavailable = todayKeys.filter(k => !brief.metrics[k]).length;
  return <main className="mx-auto max-w-5xl space-y-5 pb-8">
    <div className="flex flex-wrap justify-between items-center gap-2">
      <div>
        <h2 className="font-bold text-2xl">Today</h2>
        <p className="text-sm text-muted-foreground">Updates every five minutes · {data?.checkedAt ? 'Last check ' + new Date(data.checkedAt).toLocaleString() : 'No check recorded'}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
      <span role="status" className="text-sm">{copy}</span>
      <Button variant="outline" disabled={brief.stale} onClick={copyBrief}>Copy agent brief</Button>
      <Button variant="outline" disabled={query.isFetching} onClick={() => query.refetch()}>
        <RefreshCw className="h-4 w-4 mr-2" />Refresh
      </Button>
      </div>
    </div>
    {query.isLoading ? <p role="status">Checking queues…</p> : <div className="text-sm space-y-1 rounded-lg border bg-background p-4">
      {brief.stale && <p role="alert" className="font-semibold">Snapshot unavailable or out of date. Check the original queues now.</p>}
      <p>Report intake · {brief.watcher} {brief.watcher === 'stopped' && '(deliberate stop)'}</p>
      {!brief.stale && unavailable > 0 && <p role="alert">{unavailable} counts unavailable. Check those sources manually.</p>}
      {(!data?.delivery?.primary || !data?.delivery?.backup) && <p className="font-semibold">Alert coverage incomplete · Primary {data?.delivery?.primary ? 'configured' : 'unconfirmed'} · Backup {data?.delivery?.backup ? 'configured' : 'unconfirmed'}</p>}
      {!data?.alerts && <p>Alert history unavailable.</p>}
      {!brief.metrics.reports && <p role="alert">Report coverage incomplete. New priority alerts may be missing. Check Reports and Pending review directly.</p>}
      <p>Review signals without a target manually. They count here but do not page. Check Coop for private reviews and Zendesk for appeals. Live queue totals for those services are unknown.</p>
    </div>}
    {!brief.stale && Array.isArray(data?.alerts) && <IncidentList apiUrl={apiUrl} alerts={data.alerts} />}
    <p className="text-sm text-muted-foreground">Counts overlap. Indexed reports are candidates before resolution labels and relay bans. Confirm in Reports, including Pending review.</p>
    <div className="grid gap-5 lg:grid-cols-2 items-start">
      {groups.map(([title, keys], i) => <section key={title} className={i === 0 ? 'lg:row-span-2' : ''}>
        <h3 className="font-semibold mb-2">{title}</h3>
        <ul className="rounded-lg border bg-background divide-y">{keys.map(name => <Lane key={name} name={name} data={brief.metrics} apiUrl={apiUrl} />)}</ul>
      </section>)}
    </div>
  </main>;
}
