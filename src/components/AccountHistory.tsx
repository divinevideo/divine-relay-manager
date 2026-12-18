// ABOUTME: Actions taken on an account itself (not on its posts), for screens that are not a report about it.
// ABOUTME: A suspension is recorded under the account, so a report on its video does not list it.
import { History } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { useDecisionLog } from '@/hooks/useDecisionLog';
import { canonicalHex64 } from '../../shared/hex-id';
import { DecisionList } from './DecisionList';
import { AccountNoticeList } from './AccountNoticeList';
import { useAccountNotices } from '@/hooks/useAccountNotices';
import type { AccountNotice } from '@/lib/adminApi';

const DEFAULT_TITLE = 'Actions on this account';

export function AccountHistory({ pubkey }: { pubkey: string | null | undefined }) {
  // The id goes into the request path and can come from the address bar.
  const account = canonicalHex64(pubkey);
  const history = useDecisionLog(account);
  const { notices, error: noticesError } = useAccountNotices(account);
  return <AccountHistoryCard account={account} history={history} notices={notices} noticesError={noticesError} />;
}

export function AccountHistoryCard({ account, history, notices = [], noticesError = null, title = DEFAULT_TITLE }: {
  account: string | null;
  history: Pick<ReturnType<typeof useDecisionLog>, 'decisions' | 'hasDecisions' | 'isPending' | 'error'>;
  notices?: AccountNotice[];
  /** The messages read failed: an empty list would otherwise read as none sent. */
  noticesError?: unknown;
  title?: string;
}) {
  const { decisions, hasDecisions, isPending, error } = history;
  // Nothing on screen means nothing was done, so loading and failing say so. (With no account
  // to read, the query never runs and stays pending.) Worded from the title, which says whose
  // history it is.
  const status = hasDecisions ? null
    : error ? `${title} could not be loaded.`
    : account && isPending ? `Loading ${title.charAt(0).toLowerCase()}${title.slice(1)}...` : null;
  // The same account, worded for the messages: the default title keeps its own phrasing.
  const noticesTitle = title === DEFAULT_TITLE ? 'Messages to this account' : title.replace(/^Actions on/, 'Messages to');
  const noticesFailed = noticesError != null && noticesError !== false;
  // A failed messages read is said once the decisions have settled, loaded or failed: while they
  // still load, the one line saying so is enough.
  const decisionsSettled = !isPending;
  if (!hasDecisions && notices.length === 0 && !(noticesFailed && decisionsSettled)) {
    return status && <p className="text-xs text-muted-foreground">{status}</p>;
  }
  return (
    <Card>
      <CardHeader className="py-3">
        <CardTitle className="text-sm flex items-center gap-2 text-muted-foreground">
          <History className="h-4 w-4" />
          {hasDecisions ? `${title} (${decisions.length})` : noticesTitle}
        </CardTitle>
      </CardHeader>
      <CardContent className="py-0 pb-3">
        {status && <p className="text-xs text-muted-foreground">{status}</p>}
        {/* Keyed, so Show all does not carry over to the next account. */}
        {hasDecisions && <DecisionList key={account} decisions={decisions} />}
        {notices.length > 0 && (
          <div className={hasDecisions ? 'mt-3' : undefined}>
            {hasDecisions && <h5 className="text-xs font-medium text-muted-foreground mb-1">{noticesTitle}</h5>}
            <AccountNoticeList notices={notices} />
          </div>
        )}
        {noticesFailed && (
          <p className={`text-xs text-muted-foreground${hasDecisions || notices.length > 0 ? ' mt-3' : ''}`}>
            {noticesTitle} could not be loaded.
          </p>
        )}
      </CardContent>
    </Card>
  );
}
