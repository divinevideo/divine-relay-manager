// Preparation uses only the facts the report pane has already loaded. No
// evidence leaves the pane and opening this card has no moderation effects.
export function ReviewBrief({ scope, reports, reporters, later, sensitive, unverified, incomplete }: {
  scope: string; reports: number; reporters: number; later: boolean;
  sensitive: boolean; unverified: boolean; incomplete: boolean;
}) {
  return (
    <aside aria-label="Review brief" className="rounded-lg border bg-muted/40 px-3 py-2 text-sm space-y-1">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <h4 className="font-semibold">Review brief · {scope}</h4>
        <span className="text-muted-foreground">
          {reports} report{reports === 1 ? '' : 's'} from {reporters} reporting account{reporters === 1 ? '' : 's'} in view
        </span>
      </div>
      {sensitive && <p>Check current visibility and urgent escalation needs before continuing. Keep sensitive evidence in the protected viewer.</p>}
      {unverified && <p>Verify the account against the original event before deciding anything about its author.</p>}
      {incomplete && <p>Context is incomplete. Check the missing history before deciding.</p>}
      {later && <p>Compare new evidence with the prior decision. Reopening review does not reverse enforcement.</p>}
      {!later && !sensitive && !unverified && !incomplete && <p>Check the original context and any evidence against the allegation. Repeated reports alone do not establish a violation.</p>}
      <details>
        <summary className="cursor-pointer text-muted-foreground">Before acting</summary>
        <p>Confirm the target and scope, existing holds, timing, notice and support history. Dismissal can lift an automatic hold and close a ticket. Check the resulting state before repeating an action.</p>
      </details>
    </aside>
  );
}
