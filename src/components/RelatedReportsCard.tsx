// ABOUTME: The report pane's Related Reports card: reports on the same account and on its events.
// ABOUTME: Counted from the complete per-account read, so it does not depend on what the queue has loaded.

import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CopyableId } from "@/components/CopyableId";
import { useRelatedReports } from "@/hooks/useRelatedReports";
import { historyCount } from "@/lib/historyCount";
import { overflowLine } from "@/lib/overflowLine";
import { getCategoryLabel, getReportCategory, isHex64 } from "@/lib/constants";
import { Link2, User, FileText, Loader2 } from "lucide-react";
import { nip19 } from "nostr-tools";
import { getGroupTarget, type ReportTarget } from "../../shared/report-target";
import { parseListAddress } from "../../shared/list-report";

interface RelatedReportsCardProps {
  pubkey: string;
  currentTarget: ReportTarget | null;
}

// What a related report is about, as the moderator reads it: a list by its naddr
// (whichever version or account tag the report carries), an event as a note id,
// an account as an npub. A list address that does not encode is shown as written.
function TargetIdOf({ target }: { target: ReportTarget }) {
  if (target.type === 'address') {
    const list = parseListAddress(target.value);
    let shown = target.value;
    try {
      if (list) shown = nip19.naddrEncode({ kind: list.kind, pubkey: list.pubkey, identifier: list.d });
    } catch {
      // keep the address as written
    }
    return <CopyableId value={shown} type="hex" truncateStart={10} truncateEnd={4} size="xs" />;
  }
  // splitRelatedReports puts only event and list targets in this group, so the
  // npub arm is defensive: a pubkey must never be encoded as a note id.
  return (
    <CopyableId
      value={target.value}
      type={target.type === 'pubkey' ? 'npub' : 'note'}
      truncateStart={10}
      truncateEnd={4}
      size="xs"
    />
  );
}

const CARD_CLASS = "border-orange-200 bg-orange-50/50 dark:bg-orange-950/20";
const TITLE_CLASS = "text-sm flex items-center gap-2 text-orange-700 dark:text-orange-400";

export function RelatedReportsCard({ pubkey, currentTarget }: RelatedReportsCardProps) {
  const related = useRelatedReports(pubkey, currentTarget);

  // Not an account the read can name (none, or a p tag that is not 64 hex): there
  // is nothing to look up, and a failure here could never be retried away.
  if (!isHex64(pubkey)) return null;

  if (related.status === 'loading') {
    return (
      <Card className={CARD_CLASS}>
        <CardHeader className="py-3">
          <CardTitle className={TITLE_CLASS}>
            <Link2 className="h-4 w-4 shrink-0" />
            Related Reports: checking…
          </CardTitle>
        </CardHeader>
      </Card>
    );
  }

  // A failed read is not "no related reports": say so, and let the moderator retry.
  if (related.status === 'error') {
    return (
      <Card className={CARD_CLASS}>
        <CardHeader className="py-3">
          <CardTitle className={TITLE_CLASS}>
            <Link2 className="h-4 w-4 shrink-0" />
            Related reports could not be loaded
            <Button variant="outline" size="sm" className="ml-auto h-7" onClick={related.retry} disabled={related.retrying}>
              {related.retrying && <Loader2 className="mr-1 h-3 w-3 animate-spin" />}
              Try again
            </Button>
          </CardTitle>
        </CardHeader>
      </Card>
    );
  }

  const { userReports, eventReports, truncated } = related;
  const total = userReports.length + eventReports.length;
  // Hidden only after a complete read finds nothing. A read that stopped early
  // is not proof of nothing, so the card stays and says what was and was not read.
  if (total === 0 && !truncated) return null;
  if (total === 0) {
    return (
      <Card className={CARD_CLASS}>
        <CardHeader className="py-3">
          <CardTitle className={TITLE_CLASS}>
            <Link2 className="h-4 w-4 shrink-0" />
            Related Reports: none found for this account or its posts, but not all of their history could be read.
          </CardTitle>
        </CardHeader>
      </Card>
    );
  }

  return (
    <Card className={CARD_CLASS}>
      <CardHeader className="py-3">
        <CardTitle className={TITLE_CLASS}>
          <Link2 className="h-4 w-4 shrink-0" />
          Related Reports ({historyCount(total, truncated)} more on this account and its posts)
        </CardTitle>
      </CardHeader>
      <CardContent className="py-0 pb-3">
        <div className="space-y-2">
          {userReports.length > 0 && (
            <div>
              <p className="text-xs font-medium flex items-center gap-1 mb-1.5 text-muted-foreground">
                <User className="h-3 w-3" />
                Reports on this User ({historyCount(userReports.length, truncated)})
              </p>
              <div className="space-y-1">
                {userReports.slice(0, 3).map((r) => {
                  const cat = getReportCategory(r);
                  const catLabel = getCategoryLabel(cat);
                  return (
                    <div key={r.id} className="flex items-center gap-2 text-xs p-1.5 bg-background rounded">
                      <Badge variant="outline" className="text-xs">{catLabel}</Badge>
                      <span className="text-muted-foreground truncate flex-1">
                        {r.content?.slice(0, 40) || 'No description'}
                        {(r.content?.length || 0) > 40 && '...'}
                      </span>
                    </div>
                  );
                })}
                {userReports.length > 3 && (
                  <p className="text-xs text-muted-foreground pl-1">
                    {overflowLine(userReports.length - 3, truncated, 'user')}
                  </p>
                )}
              </div>
            </div>
          )}
          {eventReports.length > 0 && (
            <div>
              <p className="text-xs font-medium flex items-center gap-1 mb-1.5 text-muted-foreground">
                <FileText className="h-3 w-3" />
                Reports on their Events ({historyCount(eventReports.length, truncated)})
              </p>
              <div className="space-y-1">
                {eventReports.slice(0, 3).map((r) => {
                  const cat = getReportCategory(r);
                  const catLabel = getCategoryLabel(cat);
                  const target = getGroupTarget(r);
                  return (
                    <div key={r.id} className="flex items-center gap-2 text-xs p-1.5 bg-background rounded">
                      <Badge variant="outline" className="text-xs">{catLabel}</Badge>
                      {target?.value && <TargetIdOf target={target} />}
                    </div>
                  );
                })}
                {eventReports.length > 3 && (
                  <p className="text-xs text-muted-foreground pl-1">
                    {overflowLine(eventReports.length - 3, truncated, 'event')}
                  </p>
                )}
              </div>
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
