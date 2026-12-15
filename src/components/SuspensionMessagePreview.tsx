// ABOUTME: The suspend dialog's "Message they'll get" box: the message as moderation-service words it,
// ABOUTME: or that it can't be shown, with a line to send to the Relay Manager team. It never blocks Suspend.
import { useEffect, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useSuspensionMessagePreview } from '@/hooks/useSuspensionMessagePreview';
import { cn } from '@/lib/utils';
import type { SuspensionDuration } from '../../shared/suspension';
import type { SuspensionMessage } from '../../shared/suspension-message';

export type SuspensionMessagePreviewInput =
  | { kind: 'no_reason' }
  | { kind: 'invalid' }
  | { kind: 'ready'; duration: SuspensionDuration | null; message: SuspensionMessage };

const HEADING = "Message they'll get";

export function SuspensionMessagePreview({ pubkey, input, open }: {
  pubkey: string;
  input: SuspensionMessagePreviewInput;
  /** False while the dialog fades out: the box stays as it is and asks nothing more. */
  open: boolean;
}) {
  const ready = input.kind === 'ready' ? { duration: input.duration, message: input.message } : null;
  const preview = useSuspensionMessagePreview(pubkey, ready, open);

  const data = input.kind === 'ready' ? preview.data : undefined;
  const text = data && 'text' in data ? data.text : undefined;
  const receipt = data && 'receipt' in data ? data.receipt : undefined;
  const updating = text !== undefined && preview.outOfDate;

  return (
    // A plain div: a labelled section would be a second region with the message region's name.
    // min-w-0: in the dialog's grid, a long unbroken word in the note would otherwise widen it.
    <div className="min-w-0 space-y-1.5">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="text-sm font-medium leading-none">{HEADING}</h3>
        {updating && <span className="text-xs text-muted-foreground">updating...</span>}
      </div>
      {input.kind === 'no_reason' && <p className="text-sm text-muted-foreground">Choose a reason to see the message.</p>}
      {input.kind === 'invalid' && <p className="text-sm text-muted-foreground">Fix the fields above to see the message.</p>}
      {input.kind === 'ready' && data === undefined && (
        <p className="text-sm text-muted-foreground">Loading the message...</p>
      )}
      {text !== undefined && (
        // Not a live region: a screen reader would otherwise read the whole message after every
        // pause in typing. No height limit: what each choice adds must be in plain sight, so a long
        // message makes the dialog scroll instead.
        <div
          role="region"
          aria-label={HEADING}
          className={cn(
            'whitespace-pre-wrap break-words rounded-md border bg-muted/40 p-3 text-sm',
            updating && 'opacity-60',
          )}
        >
          {text}
        </div>
      )}
      {/* Always present, so a change to it is announced; empty unless the message can't be shown. The
          line to send stays outside: its cause and time change with every failure, and would be read out. */}
      <div aria-live="polite" className={cn('space-y-1 text-sm text-muted-foreground', receipt === undefined && 'sr-only')}>
        {receipt !== undefined && (
          <>
            <p><strong className="font-medium text-foreground">Something went wrong loading this message.</strong></p>
            <p>You can still suspend, and we'll still try to send it, but we can't confirm it will arrive.</p>
            <p>If this keeps happening, send the Relay Manager team this line:</p>
          </>
        )}
      </div>
      {receipt !== undefined && <Receipt line={receipt} />}
    </div>
  );
}

function Receipt({ line }: { line: string }) {
  // The lines these happened to, not a yes or no: neither is true of a newer line.
  const [copied, setCopied] = useState<string>();
  const [refused, setRefused] = useState<string>();
  useEffect(() => {
    if (copied === undefined) return;
    const timer = setTimeout(() => setCopied(undefined), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  const done = copied === line;
  const selectByHand = refused === line;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(line);
      setCopied(line);
      setRefused(undefined);
    } catch (err) {
      console.error('Failed to copy:', err);
      setRefused(line);
    }
  };

  return (
    <>
      <div className="flex items-start gap-2">
        <code className="min-w-0 flex-1 select-all break-words rounded-md border bg-muted/40 px-2 py-1.5 text-xs">{line}</code>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void copy()}
          aria-label={done ? 'Copied the line' : 'Copy the line for the Relay Manager team'}
        >
          {done ? <Check className="mr-1.5 h-3.5 w-3.5" /> : <Copy className="mr-1.5 h-3.5 w-3.5" />}
          {done ? 'Copied' : 'Copy'}
        </Button>
      </div>
      {/* Always present, like the one above, so the hint is announced when it appears. */}
      <p aria-live="polite" className={cn('text-xs text-muted-foreground', !selectByHand && 'sr-only')}>
        {selectByHand && 'Select the line to copy it'}
      </p>
    </>
  );
}
