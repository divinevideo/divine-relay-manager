import { describe, it, expect } from 'vitest';
import worker from './index';
import { partialEnv } from './test-helpers/partial-env';

const read = (path: string, headers: Record<string, string> = {}, method = 'GET') =>
  worker.fetch(new Request('https://test.invalid/api/' + path, { headers, method }),
    partialEnv<Parameters<typeof worker.fetch>[1]>({
      ADMIN_API_KEY: 'human', TODAY_READ_KEY: 'reader', ALLOWED_ORIGINS: '',
    }), {} as ExecutionContext);

describe('Today routes', () => {
  it('limits the agent to an aggregate GET and fails closed without the service key', async () => {
    const headers = { 'X-Today-Key': 'reader' };
    const response = await read('internal/today', headers);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    const brief = await response.json() as Record<string, unknown>;
    expect(brief.stale).toBe(true);
    expect(brief).not.toHaveProperty('alerts');
    expect(brief).not.toHaveProperty('delivery');
    expect((await read('internal/today')).status).toBe(401);
    expect((await read('internal/today', { 'X-Today-Key': 'wrong' })).status).toBe(401);
    expect((await read('internal/today', headers, 'POST')).status).toBe(401);
    for (const url of ['today','today/follow-ups?lane=timers','reports','age-review/cases']) expect((await read(url, headers)).status).toBe(401);
    expect((await read('today/ack', headers, 'POST')).status).toBe(401);
  });
  it('requires a named moderator to acknowledge even with the global login gate off', async () => {
    const headers = { 'X-Admin-Key': 'human' };
    expect((await read('today', headers)).status).toBe(200);
    expect((await read('today/follow-ups?lane=timers', headers)).status).toBe(401);
    expect((await read('today/ack', headers, 'POST')).status).toBe(401);
  });
});
