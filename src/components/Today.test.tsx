import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { TodayPage, TodayStatus } from './Today';
import { ReviewBrief } from './ReviewBrief';
import { MAX_SNAPSHOT_AGE, todayKeys } from '../../shared/today';

const session = vi.hoisted(() => ({ credentials: {} as object | null, getModeratorToken: () => 'verified-login' }));
vi.mock('@/hooks/useDivineSession', () => ({ useDivineSession: () => session }));
const apiUrl = 'https://api.example.test';
const snapshot = () => ({
  checkedAt: Date.now(), stale: false, watcher: 'connected',
  metrics: { timers: { count: 0, oldestAt: Date.now() }, ...Object.fromEntries(todayKeys.map(key => [key, { count: 0, oldestAt: null }])),
    sensitive: { count: 2, oldestAt: Date.now() - 3600000 }, notices: null },
  alerts: [{ id: 'incident', signal: 'sensitive', openedAt: Date.now(), count: 2, acknowledgedAt: null,
    primary: 'failed', backup: 'sent' }],
  delivery: { primary: true, backup: true },
});
function mount() {
  const client = new QueryClient({defaultOptions:{ queries:{retry:false} }});
  const app = () => <QueryClientProvider client={client}>
    <MemoryRouter><TodayStatus apiUrl={apiUrl} /><TodayPage apiUrl={apiUrl} /></MemoryRouter>
  </QueryClientProvider>;
  const root = render(app());
  return () => root.rerender(app());
}
afterEach(() => { session.credentials = {}; vi.unstubAllGlobals(); });

describe('Today', () => {
  it('keeps missing data distinct, shows the hold and acknowledges only an alert with the login', async () => {
    const data = snapshot();
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        data.alerts = [];
        return Response.json({ success: true });
      }
      return Response.json(data);
    });
    vi.stubGlobal('fetch', fetch);
    mount();
    const ack = await screen.findByRole('button', { name: /Acknowledge/ });
    expect(screen.getByText('Notices to verify').closest('li')).toHaveTextContent('Unknown');
    expect(screen.getByRole('link', { name: /Sensitive review/ })).toHaveAttribute('href', '/reports?view=sensitive');
    expect(screen.getByText(/2 sensitive/)).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledTimes(1);
    fireEvent.click(ack);
    await waitFor(() => expect(fetch.mock.calls.some(([url, init]) => url.endsWith('/api/today/ack?id=incident')
      && new Headers(init?.headers).get('X-Divine-Login-Token') === 'verified-login')).toBe(true));
    await waitFor(() => expect(screen.queryByRole('button', { name: /Acknowledge/ })).toBeNull());
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  });
  it('requests follow-up references only on demand and keeps them out of the agent brief', async () => {
    const data = snapshot();
    data.metrics.timers.count = 1;
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const fetch = vi.fn(async (url: string) => url.includes('follow-ups')
      ? Response.json({ rows: [{ ref: 'timer', state: 'lifting', pubkey: 'a'.repeat(64), at: Date.now() }], more: false })
      : Response.json(data));
    vi.stubGlobal('fetch', fetch);
    mount();
    const open = await screen.findByRole('button', { name: /Inspect Suspension follow-up/i });
    expect(fetch).toHaveBeenCalledTimes(1);
    fireEvent.click(open);
    expect(await screen.findByRole('link', { name: /lifting/ })).toHaveAttribute('href', '/users/' + 'a'.repeat(64));
    fireEvent.click(screen.getByRole('button', { name: /Copy agent brief/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(expect.stringContaining('sensitive')));
    expect(writeText).toHaveBeenCalledWith(expect.not.stringMatching(/incident|lifting|aaaaaa|verified-login/));
  });
  it('shows the complete hold reference on demand even without a report to open', async () => {
    const id = 'f'.repeat(64);
    const fetch = vi.fn(async (url: string) => url.includes('follow-ups?lane=sensitive')
      ? Response.json({ rows: [{ ref: 'event:' + id, state: 'auto_hidden', eventId: id, at: Date.now() }], more: false })
      : Response.json(snapshot()));
    vi.stubGlobal('fetch', fetch);
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Inspect open holds' }));
    expect(await screen.findByText(/event:ffff/)).toHaveTextContent(id);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it.each([true, false])('clears details on sign-out before identity resolves (pending=%s)', async pending => {
    let resolve!: (response: Response) => void;
    const reply = new Promise<Response>(done => { resolve = done; });
    vi.stubGlobal('fetch', vi.fn((url: string) => url.includes('follow-ups') ? reply : Promise.resolve(Response.json(snapshot()))));
    const refresh = mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Inspect open holds' }));
    const finish = () => resolve(Response.json({ rows: [{ ref: 'held-reference', state: 'held' }], more: false }));
    if (!pending) {
      finish();
      await screen.findByText(/held-reference/);
    }
    session.credentials = null;
    refresh();
    if (pending) finish();
    await waitFor(() => expect(screen.queryByText(/Checking…/)).toBeNull());
    expect(screen.queryByText(/held-reference/)).toBeNull();
    expect(screen.queryByText('Close details')).toBeNull();
  });
  it('fails visibly on stale data and does not offer an old alert for acknowledgment', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ...snapshot(), stale: true })));
    mount();
    expect(await screen.findByText(/Snapshot unavailable/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Acknowledge/ })).toBeNull();
    expect(screen.queryByText(/2 sensitive/)).toBeNull();
  });
  it('expires the dashboard and badge while offline with warm cached results', async () => {
    vi.useFakeTimers();
    const client = new QueryClient();
    try {
      const data = snapshot();
      client.setQueryData(['today', apiUrl], data);
      render(<QueryClientProvider client={client}>
        <MemoryRouter><TodayStatus apiUrl={apiUrl} /><TodayPage apiUrl={apiUrl} /></MemoryRouter>
      </QueryClientProvider>);
      expect(screen.getByText(/2 sensitive/)).toBeInTheDocument();
      onlineManager.setOnline(false);
      await act(async () => { await vi.advanceTimersByTimeAsync(MAX_SNAPSHOT_AGE + 100); });
      expect(screen.getByText(/Snapshot unavailable/)).toBeInTheDocument();
      expect(screen.getByText(/Today · Check coverage/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Acknowledge/ })).toBeNull();
    } finally {
      client.clear();
      onlineManager.setOnline(true);
      vi.useRealTimers();
    }
  });

  it('shows the native queues on an outage', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 503 })));
    mount();
    expect(await screen.findByText(/Snapshot unavailable/)).toBeInTheDocument();
    expect(screen.getByRole('link', {name:/Age deadlines/})).toHaveAttribute('href', '/age-review');
  });
  it('keeps decision preparation local and prioritizes evidence gaps', () => {
    render(<ReviewBrief sensitive={false} incomplete={true} later={true} unverified={true}
      scope="Post" reports={3} reporters={1} />);
    expect(screen.getByText(/Verify the account/)).toBeInTheDocument();
    expect(screen.getByText(/incomplete/i)).toBeInTheDocument();
    expect(screen.getByText(/3 reports/)).toHaveTextContent('1 reporting account');
    expect(screen.queryByRole('button')).toBeNull();
  });
});
