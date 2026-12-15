// ABOUTME: Asks how long to suspend an account for and what to tell the person, or what its new end
// ABOUTME: should be, and previews the end. The worker checks the same rules.
import { useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { SuspensionMessageFields, type SuspensionMessageDraft } from './SuspensionMessageFields';
import { SuspensionMessagePreview, type SuspensionMessagePreviewInput } from './SuspensionMessagePreview';
import { cn } from '@/lib/utils';
import { SUSPENSION_END_UNAVAILABLE } from '@/lib/suspensionEndText';
import {
  checkSuspensionDuration,
  DURATION_ERROR,
  formatSuspensionEnd,
  suspensionEndsAt,
  type SuspensionDuration,
  type SuspensionUnit,
} from '../../shared/suspension';
import { checkSuspensionMessage, type SuspensionMessage } from '../../shared/suspension-message';

interface SuspensionDurationDialogProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  mode: 'suspend' | 'change';
  /** Change mode: the end now. null is a suspension with no end; undefined is not known, and leaves the line out. */
  currentEndsAt?: string | null;
  /** Suspend mode: the server is known not to tell people the length or end (automatic lifting is off). */
  endNotTold?: boolean;
  /** Suspend mode: the account, for the "Message they'll get" preview. Without it no preview shows. */
  pubkey?: string;
  isPending: boolean;
  /** null: no end date (suspend mode only). `message` is what to tell the person, always given in suspend mode and never in change mode. The dialog closes once this resolves, and stays open if it throws. */
  onConfirm(duration: SuspensionDuration | null, message?: SuspensionMessage): void | Promise<void>;
}

// An end that won't parse is unknown, so it gets the end line's words rather
// than a formatted "NaN" date.
function currentLine(currentEndsAt: string | null): string {
  if (!currentEndsAt) return 'Currently: no end date';
  if (Number.isNaN(new Date(currentEndsAt).getTime())) return SUSPENSION_END_UNAVAILABLE;
  return `Currently: ${formatSuspensionEnd(currentEndsAt)}`;
}

export function SuspensionDurationDialog(p: SuspensionDurationDialogProps) {
  // Without a "Currently" line there is no description; say so, so Radix does
  // not point aria-describedby at nothing.
  const described = p.mode === 'change' && p.currentEndsAt !== undefined;
  // A suspend dialog may hold a typed note, so the easy ways to lose one are blocked: a stray click
  // outside, and closing before the request answers (if it failed, the note would be gone). Cancel,
  // Escape or the host showing another account still discard it. The form closes itself after a
  // success through p.onOpenChange, which this does not block.
  const suspending = p.mode === 'suspend';
  const onOpenChange = (open: boolean) => { if (!(suspending && p.isPending)) p.onOpenChange(open); };
  return (
    <Dialog open={p.open} onOpenChange={onOpenChange}>
      {/* The form lives inside the content, which unmounts on close, so each opening starts fresh. */}
      <DialogContent
        className="max-h-dvh overflow-y-auto sm:max-h-[90dvh] sm:max-w-md"
        onInteractOutside={(e) => { if (suspending) e.preventDefault(); }}
        {...(described ? {} : { 'aria-describedby': undefined })}
      >
        <DurationForm {...p} />
      </DialogContent>
    </Dialog>
  );
}

function DurationForm({ open, onOpenChange, mode, currentEndsAt, endNotTold, pubkey, isPending, onConfirm }: SuspensionDurationDialogProps) {
  const ids = useId();
  const [length, setLength] = useState('');
  const [unit, setUnit] = useState<SuspensionUnit>('days');
  const [noEnd, setNoEnd] = useState(false);
  const [draft, setDraft] = useState<SuspensionMessageDraft>({ banWarning: false, note: '' });

  const openEnded = mode === 'suspend' && noEnd;
  // An empty field is not a number: Number('') is 0, which the rule would
  // reject anyway, but say so explicitly rather than lean on that.
  const checked = length.trim() === ''
    ? { ok: false as const }
    : checkSuspensionDuration({ value: Number(length), unit });
  const message = mode === 'suspend' ? checkSuspensionMessage(draft) : undefined;
  const valid = (openEnded || checked.ok) && message?.ok !== false;

  // What the preview box can show: nothing to ask for until a reason is picked and every field
  // passes the checks above. The preview never decides whether Suspend is enabled.
  const previewInput: SuspensionMessagePreviewInput = !draft.reason
    ? { kind: 'no_reason' }
    : (openEnded || checked.ok) && message?.ok
      ? { kind: 'ready', duration: openEnded ? null : (checked as { ok: true; duration: SuspensionDuration }).duration, message: message.message }
      : { kind: 'invalid' };

  // isPending arrives a render late, so a second click straight after the first still reads false.
  const inFlight = useRef(false);
  const confirm = async () => {
    // Not open: the form stays mounted, and clickable, while the dialog fades out.
    if (!open || !valid || isPending || inFlight.current) return;
    inFlight.current = true;
    try {
      const duration = openEnded ? null : (checked as { ok: true; duration: SuspensionDuration }).duration;
      await (message?.ok ? onConfirm(duration, message.message) : onConfirm(duration));
      onOpenChange(false);
    } catch {
      // The caller has said what went wrong; stay open so the moderator can retry.
    } finally {
      inFlight.current = false;
    }
  };

  const title = mode === 'suspend' ? 'Suspend account' : 'Change end date';
  const confirmLabel = mode === 'suspend'
    ? (isPending ? 'Suspending...' : 'Suspend')
    : (isPending ? 'Saving...' : 'Change end date');

  return (
    <>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        {mode === 'change' && currentEndsAt !== undefined && (
          <DialogDescription>{currentLine(currentEndsAt)}</DialogDescription>
        )}
      </DialogHeader>

      <div className="space-y-3">
        <div className="space-y-1.5">
          <Label htmlFor={`${ids}-length`}>Length</Label>
          <div className="flex gap-2">
            <Input
              id={`${ids}-length`}
              type="number"
              inputMode="numeric"
              min={1}
              step={1}
              value={length}
              onChange={(e) => setLength(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') void confirm(); }}
              disabled={openEnded || isPending}
              className="w-28"
              autoFocus
            />
            <select
              aria-label="Unit"
              value={unit}
              onChange={(e) => setUnit(e.target.value as SuspensionUnit)}
              disabled={openEnded || isPending}
              className="h-10 rounded-md border border-input bg-background px-3 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <option value="hours">Hours</option>
              <option value="days">Days</option>
            </select>
          </div>
        </div>

        {mode === 'suspend' && (
          <div className="flex items-center gap-2">
            <Checkbox
              id={`${ids}-no-end`}
              checked={noEnd}
              onCheckedChange={(v) => setNoEnd(v === true)}
              disabled={isPending}
            />
            <Label htmlFor={`${ids}-no-end`}>No end date</Label>
          </div>
        )}

        {!openEnded && (
          checked.ok ? (
            <p className="text-sm">Ends {formatSuspensionEnd(suspensionEndsAt(checked.duration, new Date()))}</p>
          ) : (
            // Empty is not wrong yet, so it reads as the instruction it is; a value
            // that breaks the rule is marked as an error.
            <p className={cn('text-sm', length.trim() === '' ? 'text-muted-foreground' : 'text-destructive')}>
              {DURATION_ERROR}
            </p>
          )
        )}
        {mode === 'suspend' && !openEnded && endNotTold && (
          <p className="text-sm text-muted-foreground">They won't be told a length or end date while automatic lifting is off.</p>
        )}
      </div>

      {mode === 'suspend' && <SuspensionMessageFields draft={draft} onChange={setDraft} disabled={isPending} />}

      {mode === 'suspend' && pubkey && <SuspensionMessagePreview pubkey={pubkey} input={previewInput} open={open} />}

      <DialogFooter>
        <Button variant="outline" onClick={() => onOpenChange(false)} disabled={isPending}>Cancel</Button>
        <Button onClick={() => void confirm()} disabled={!valid || isPending}>{confirmLabel}</Button>
      </DialogFooter>
    </>
  );
}
