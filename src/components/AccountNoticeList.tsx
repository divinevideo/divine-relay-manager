// ABOUTME: Lists the messages sent to an account and whether each reached the person's relays.
// ABOUTME: Wording stays at what is known: sent to relays, nothing about arrival or reading.
import type { AccountNotice } from '@/lib/adminApi';
import { toUtcIso } from '../../shared/age-review';

const KIND_LABELS: Record<AccountNotice['kind'], string> = {
  ACCOUNT_SUSPENDED: 'Suspension message',
  ACCOUNT_SUSPENSION_CHANGED: 'Suspension update message',
  ACCOUNT_RESTORED: 'Restored message',
  ACCOUNT_BANNED: 'Ban message',
};

const STATE_TEXT: Record<AccountNotice['state'], string> = {
  sent: "Sent to the person's relays",
  failed: 'Not sent: failed',
  unconfirmed: 'Unconfirmed: may have been sent',
};

// A kind or state added later renders raw instead of crashing the history.
const lookup = (table: Record<string, string>, key: string) =>
  Object.prototype.hasOwnProperty.call(table, key) ? table[key] : key;

export function AccountNoticeList({ notices }: { notices: AccountNotice[] }) {
  return (
    <ul className="space-y-1 text-xs">
      {notices.map(n => {
        const at = toUtcIso(n.stateAt);
        return (
          <li key={n.id}>
            {lookup(KIND_LABELS, n.kind)}: {lookup(STATE_TEXT, n.state)}
            {at ? `, ${new Date(at).toLocaleString()}` : ''}
            {n.source === 'timer' ? ' (automatic)' : ''}
          </li>
        );
      })}
    </ul>
  );
}
