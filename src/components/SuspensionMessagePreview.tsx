// ABOUTME: The suspend dialog's "Message they'll get" box: the message as moderation-service words it,
// ABOUTME: or why it can't be shown. It never blocks Suspend.
import { useSuspensionMessagePreview } from '@/hooks/useSuspensionMessagePreview';
import { cn } from '@/lib/utils';
import type { SuspensionDuration } from '../../shared/suspension';
import type { SuspensionMessage } from '../../shared/suspension-message';

export type SuspensionMessagePreviewInput =
  | { kind: 'no_reason' }
  | { kind: 'invalid' }
  | { kind: 'ready'; duration: SuspensionDuration | null; message: SuspensionMessage };

const HEADING = "Message they'll get";
const NOT_SUPPORTED = "The message preview isn't available yet. They'll still get the message.";
const ERROR = "Can't show the message right now. You can still suspend; they'll get the message built from your choices.";

export function SuspensionMessagePreview({ pubkey, input }: { pubkey: string; input: SuspensionMessagePreviewInput }) {
  const ready = input.kind === 'ready' ? { duration: input.duration, message: input.message } : null;
  const preview = useSuspensionMessagePreview(pubkey, ready);

  const data = input.kind === 'ready' ? preview.data : undefined;
  const text = data && 'text' in data && !preview.isError ? data.text : undefined;
  const status = input.kind !== 'ready' ? ''
    : preview.isError ? ERROR
    : data && 'unavailable' in data ? (data.unavailable === 'not_supported' ? NOT_SUPPORTED : ERROR)
    : '';
  const updating = text !== undefined && preview.isFetching;

  return (
    // A plain div: a labelled section would be a second region with the message region's name.
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="text-sm font-medium leading-none">{HEADING}</h3>
        {updating && <span className="text-xs text-muted-foreground">updating...</span>}
      </div>
      {input.kind === 'no_reason' && <p className="text-sm text-muted-foreground">Choose a reason to see the message.</p>}
      {input.kind === 'invalid' && <p className="text-sm text-muted-foreground">Fix the fields above to see the message.</p>}
      {input.kind === 'ready' && text === undefined && !status && (
        <p className="text-sm text-muted-foreground">Loading the message...</p>
      )}
      {text !== undefined && (
        // Not a live region: a screen reader would otherwise read the whole message after every
        // pause in typing. Focusable, so it can be read and scrolled from the keyboard.
        <div
          role="region"
          aria-label={HEADING}
          tabIndex={0}
          className={cn(
            'max-h-60 overflow-y-auto whitespace-pre-wrap break-words rounded-md border bg-muted/40 p-3 text-sm',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
            updating && 'opacity-60',
          )}
        >
          {text}
        </div>
      )}
      {/* Always present, so a change to it is announced; empty unless the preview is unavailable. */}
      <p aria-live="polite" className={cn('text-sm text-muted-foreground', !status && 'sr-only')}>{status}</p>
    </div>
  );
}
