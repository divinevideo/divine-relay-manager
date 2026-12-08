// ABOUTME: The rows of a decision history: what was done, why, when, and a suspension's note.
// ABOUTME: Shared by a report's own history and an account's history.
import { useEffect, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import type { ModerationDecision } from '@/lib/adminApi';
import { toUtcIso } from '../../shared/age-review';
import { RETENTION_DAYS } from '../../shared/retention';

const SHOWN = 5;
const NOTE_RETENTION_MS = RETENTION_DAYS.suspensionNote * 86_400_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

export function DecisionList({ decisions }: { decisions: ModerationDecision[] }) {
  const [all, setAll] = useState(false);
  const [, checkExpiry] = useState(0);
  const now = Date.now();
  let nextExpiry = Infinity;
  const rows = (all ? decisions : decisions.slice(0, SHOWN)).map(decision => {
    const note = decision.suspension_message?.note;
    if (!note) return { decision };
    // D1 writes UTC timestamps without a time zone. Match the worker's cutoff.
    const createdAt = decision.created_at.replace(' ', 'T');
    const expiresAt = Date.parse(createdAt.endsWith('Z') ? createdAt : `${createdAt}Z`) + NOTE_RETENTION_MS;
    if (!(expiresAt > now)) return { decision };
    nextExpiry = Math.min(nextExpiry, expiresAt);
    return { decision, note };
  });

  // The worker filters expired notes on read. Apply the same cutoff to notes
  // already cached in an open report or account history, even while offline.
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return;
    let timeout: number;
    const schedule = () => {
      const remaining = nextExpiry - Date.now();
      if (remaining <= 0) checkExpiry(count => count + 1);
      else timeout = window.setTimeout(schedule, Math.min(remaining, MAX_TIMEOUT_MS));
    };
    schedule();
    return () => window.clearTimeout(timeout);
  }, [nextExpiry]);

  return (
    <div className="space-y-2">
      {rows.map(({ decision, note }) => (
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
            {note && (
              <div className="mt-2 border-l-2 pl-2">
                <p className="text-muted-foreground">Note written for the person</p>
                <p dir="auto" className="whitespace-pre-wrap break-words">{note}</p>
              </div>
            )}
          </div>
          {/* created_at is SQLite's CURRENT_TIMESTAMP: UTC, with no zone that new Date() would see. */}
          <span className="text-muted-foreground shrink-0">
            {new Date(toUtcIso(decision.created_at) ?? '').toLocaleDateString()}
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
