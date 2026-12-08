// ABOUTME: Actions taken on an account itself (not on its posts), for screens that are not a report about it.
// ABOUTME: A suspension is recorded under the account, so a report on its video does not list it.
import { History } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { useDecisionLog } from '@/hooks/useDecisionLog';
import { canonicalHex64 } from '../../shared/hex-id';
import { DecisionList } from './DecisionList';

export function AccountHistory({ pubkey, title }: { pubkey: string | null | undefined; title?: string }) {
  // The id goes into the request path and can come from the address bar.
  const account = canonicalHex64(pubkey);
  const history = useDecisionLog(account);
  return <AccountHistoryCard account={account} history={history} title={title} />;
}

export function AccountHistoryCard({ account, history, title = 'Actions on this account' }: {
  account: string | null;
  history: Pick<ReturnType<typeof useDecisionLog>, 'decisions' | 'hasDecisions' | 'isPending' | 'error'>;
  title?: string;
}) {
  const { decisions, hasDecisions, isPending, error } = history;
  if (!hasDecisions) {
    // Nothing on screen means nothing was done, so loading and failing say so. (With no account
    // to read, the query never runs and stays pending.) Worded from the title, so when a report
    // pane shows two of these, each says whose it is.
    const status = error ? `${title} could not be loaded.`
      : account && isPending ? `Loading ${title.charAt(0).toLowerCase()}${title.slice(1)}...` : null;
    return status && <p className="text-xs text-muted-foreground">{status}</p>;
  }
  return (
    <Card>
      <CardHeader className="py-3">
        <CardTitle className="text-sm flex items-center gap-2 text-muted-foreground">
          <History className="h-4 w-4" />
          {title} ({decisions.length})
        </CardTitle>
      </CardHeader>
      <CardContent className="py-0 pb-3">
        {/* Keyed, so Show all does not carry over to the next account. */}
        <DecisionList key={account} decisions={decisions} />
      </CardContent>
    </Card>
  );
}
