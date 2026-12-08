// ABOUTME: The rows of a decision history: what was done, why, when, and a suspension's note.
// ABOUTME: Shared by a report's own history and an account's history.
import { useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import type { ModerationDecision } from '@/lib/adminApi';

const SHOWN = 5;

export function DecisionList({ decisions }: { decisions: ModerationDecision[] }) {
  const [all, setAll] = useState(false);
  return (
    <div className="space-y-2">
      {(all ? decisions : decisions.slice(0, SHOWN)).map((decision) => (
        <div key={decision.id} className="flex items-start justify-between gap-2 text-xs p-2 bg-background rounded">
          <div className="min-w-0">
            <Badge variant="outline" className="text-xs mb-1">
              {decision.action.replace(/_/g, ' ')}
            </Badge>
            {/* For a suspension this already words the reason, context and ban warning. */}
            {decision.reason && (
              <p className="text-muted-foreground mt-1 break-words">{decision.reason}</p>
            )}
            {/* "Written for", not "sent to": the history does not know whether it arrived. */}
            {decision.suspension_message?.note && (
              <div className="mt-2 border-l-2 pl-2">
                <p className="text-muted-foreground">Note written for the person</p>
                <p dir="auto" className="whitespace-pre-wrap break-words">{decision.suspension_message.note}</p>
              </div>
            )}
          </div>
          <span className="text-muted-foreground shrink-0">
            {new Date(decision.created_at).toLocaleDateString()}
          </span>
        </div>
      ))}
      {decisions.length > SHOWN && (
        <Button variant="ghost" size="sm" className="h-7 text-xs" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? 'Show fewer' : `Show all ${decisions.length}`}
        </Button>
      )}
    </div>
  );
}
