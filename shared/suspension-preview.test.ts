import { describe, expect, it } from 'vitest';
import { previewFailureText, previewReceipt, readPreviewFailure, type PreviewFailure } from './suspension-preview';

const CAUSES: [PreviewFailure, string][] = [
  [{ cause: 'timeout', seconds: 3 }, 'moderation-service timed out after 3s'],
  [{ cause: 'status', status: 503 }, 'moderation-service answered 503'],
  [{ cause: 'no_route' }, 'moderation-service has no preview route'],
  [{ cause: 'no_answer' }, 'no answer from moderation-service'],
  [{ cause: 'no_credentials' }, 'relay-manager has no moderation-service credentials'],
  [{ cause: 'database' }, 'relay-manager database error'],
  [{ cause: 'internal' }, 'relay-manager error'],
  [{ cause: 'worker_status', status: 404 }, 'relay-manager answered 404'],
  [{ cause: 'worker_no_answer' }, 'no answer from relay-manager'],
];

describe('previewFailureText', () => {
  it.each(CAUSES)('words %j as "%s"', (failure, text) => {
    expect(previewFailureText(failure)).toBe(text);
  });
});

describe('previewReceipt', () => {
  it('is the cause and the time, in UTC to the minute', () => {
    expect(previewReceipt({ cause: 'status', status: 503 }, new Date('2026-12-10T20:34:59.999Z')))
      .toBe('suspend-preview: moderation-service answered 503, 2026-12-10 20:34 UTC');
  });

  it('gives UTC whatever zone the time was written in', () => {
    expect(previewReceipt({ cause: 'no_route' }, new Date('2026-12-10T23:05:00-05:00')))
      .toBe('suspend-preview: moderation-service has no preview route, 2026-12-11 04:05 UTC');
  });
});

describe('readPreviewFailure', () => {
  it.each(CAUSES.slice(0, 7))('reads back %j', (failure) => {
    expect(readPreviewFailure(JSON.parse(JSON.stringify(failure)))).toEqual(failure);
  });

  it.each([
    ['nothing', undefined],
    ['null', null],
    ['a bare string', 'error'],
    ['an unknown cause', { cause: 'ZEBRA-7731' }],
    ['a property every object has', { cause: 'toString' }],
    ['a timeout without its length', { cause: 'timeout' }],
    ['a timeout length that is text', { cause: 'timeout', seconds: 'ZEBRA-7731' }],
    ['a negative timeout length', { cause: 'timeout', seconds: -1 }],
    ['a status that is text', { cause: 'status', status: 'ZEBRA-7731' }],
    ['a status that is no HTTP status', { cause: 'status', status: 7731 }],
    ['a status with a fraction', { cause: 'status', status: 503.5 }],
    // Only the browser can know these two, so a worker answer claiming one is not readable.
    ['a claim that relay-manager itself refused', { cause: 'worker_status', status: 404 }],
    ['a claim that relay-manager never answered', { cause: 'worker_no_answer' }],
  ])('reads %s as a relay-manager error', (_name, value) => {
    expect(readPreviewFailure(value)).toEqual({ cause: 'internal' });
  });

  it('keeps only the fields it knows', () => {
    expect(readPreviewFailure({ cause: 'status', status: 503, detail: 'ZEBRA-7731' })).toEqual({ cause: 'status', status: 503 });
    expect(readPreviewFailure({ cause: 'no_route', detail: 'ZEBRA-7731' })).toEqual({ cause: 'no_route' });
  });
});
