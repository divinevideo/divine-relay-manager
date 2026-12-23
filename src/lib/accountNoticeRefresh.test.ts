// ABOUTME: Tests the signal that an account action ran, which open account-message lists
// ABOUTME: listen to so they re-read while the worker records the message.
import { describe, expect, it, vi } from 'vitest';
import {
  ACCOUNT_NOTICE_REFRESH_WINDOW_MS,
  isRefreshingAccountNotices,
  noteAccountAction,
  onAccountAction,
} from './accountNoticeRefresh';

const PK = 'ab'.repeat(32);

describe('accountNoticeRefresh', () => {
  describe('noteAccountAction', () => {
    it('tells listeners the lowercase account', () => {
      const listener = vi.fn();
      const stop = onAccountAction(listener);
      noteAccountAction(PK.toUpperCase());
      stop();
      expect(listener).toHaveBeenCalledWith(PK);
    });

    it('stops telling a listener once it unsubscribes', () => {
      const listener = vi.fn();
      onAccountAction(listener)();
      noteAccountAction(PK);
      expect(listener).not.toHaveBeenCalled();
    });
  });

  describe('isRefreshingAccountNotices', () => {
    it('is true for the refresh window after an action on that account, and false after', () => {
      const pk = 'cd'.repeat(32);
      noteAccountAction(pk, 1_000);
      expect(isRefreshingAccountNotices(pk.toUpperCase(), 1_000 + ACCOUNT_NOTICE_REFRESH_WINDOW_MS - 1)).toBe(true);
      expect(isRefreshingAccountNotices(pk, 1_000 + ACCOUNT_NOTICE_REFRESH_WINDOW_MS)).toBe(false);
    });

    it('is false for an account with no action', () => {
      expect(isRefreshingAccountNotices('ef'.repeat(32))).toBe(false);
    });
  });
});
