// ABOUTME: Report detail's notice above the account actions when the post's author isn't confirmed.
// ABOUTME: The account is then only the one the report names, so a moderator confirms it first.

import { nip19 } from 'nostr-tools';
import { AlertTriangle } from 'lucide-react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';

interface NamedAccountNoticeProps {
  pubkey: string;
  /** The account's profile name, if it has one. */
  name?: string;
  /** The reads that could tell who wrote the post are still out. */
  checking: boolean;
  /** The moderator has confirmed this account for this report. */
  confirmed: boolean;
  onConfirm: () => void;
  /** Moves focus to the account actions, which confirming brings up. */
  focusActions: () => void;
}

/** Key it by report and account: its open question is about one of each. */
export function NamedAccountNotice({ pubkey, name, checking, confirmed, onConfirm, focusActions }: NamedAccountNoticeProps) {
  let npub = pubkey;
  try {
    npub = nip19.npubEncode(pubkey);
  } catch {
    // The report's tag may not be a real key. Show it as written.
  }

  return (
    <div className={checking ? undefined : 'space-y-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 dark:border-amber-800 dark:bg-amber-950/30'}>
      {/* One region for both, so a screen reader hears the first become the second. */}
      <div role="status" className="text-sm">
        {checking ? (
          <p className="text-muted-foreground">Checking who wrote this post...</p>
        ) : (
          <div className="flex gap-2 text-amber-800 dark:text-amber-300">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <p>We couldn't confirm who wrote this post. The account shown is the one the reporter named. Check it before taking action.</p>
          </div>
        )}
      </div>
      {!checking && (
        <AlertDialog>
          {!confirmed && (
            <AlertDialogTrigger asChild>
              <Button variant="outline" size="sm">Act on the account they named</Button>
            </AlertDialogTrigger>
          )}
          <AlertDialogContent
            // Confirming removes the button that focus would return to.
            onCloseAutoFocus={event => {
              if (!confirmed) return;
              event.preventDefault();
              focusActions();
            }}
          >
            <AlertDialogHeader>
              <AlertDialogTitle>Is this the right account?</AlertDialogTitle>
              <AlertDialogDescription className="[overflow-wrap:anywhere]">
                The reporter named {name ? `${name}, ` : ''}{npub}. We couldn't confirm they wrote the reported post. Look at their profile and other posts first.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction onClick={onConfirm}>Yes, show account actions</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </div>
  );
}
