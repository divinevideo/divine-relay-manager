// ABOUTME: The suspend dialog's fields for what the person is told: reason, context, ban warning, note.
// ABOUTME: The rules are the worker's own (checkSuspensionMessage), so the two cannot disagree.
import { useId } from 'react';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import {
  cleanSuspensionNote,
  SUSPENSION_NOTE_MAX,
  SUSPENSION_QUALIFIERS,
  SUSPENSION_REASONS,
  suspensionNoteLength,
  type SuspensionQualifier,
  type SuspensionReason,
} from '../../shared/suspension-message';

/** The fields as typed. checkSuspensionMessage turns them into the message, leaving out what is unused. */
export interface SuspensionMessageDraft {
  /** Undefined until one is chosen, which checkSuspensionMessage refuses. */
  reason?: SuspensionReason;
  qualifier?: SuspensionQualifier;
  banWarning: boolean;
  note: string;
}

const QUALIFIER_LABELS: Record<SuspensionQualifier | 'none', string> = {
  none: 'None',
  more_serious: 'This is a more serious violation',
  follows_earlier: 'This follows an earlier suspension',
};

const keysOf = <T extends object>(table: T) => Object.keys(table) as (keyof T)[];
const capitalize = (words: string) => words[0].toUpperCase() + words.slice(1);

export function SuspensionMessageFields({ draft, onChange, disabled }: {
  draft: SuspensionMessageDraft;
  onChange(draft: SuspensionMessageDraft): void;
  disabled: boolean;
}) {
  const ids = useId();
  const noteRequired = draft.reason === 'other';
  const length = suspensionNoteLength(draft.note);
  const tooLong = length > SUSPENSION_NOTE_MAX;
  // Past its raw cap suspensionNoteLength gives UTF-16 units, so 1,001 emoji would show as 2002.
  // Count characters there instead; under the cap the cleaned count is never the larger.
  const used = tooLong ? Math.min(length, [...draft.note].length) : length;
  const missing = noteRequired && !tooLong && cleanSuspensionNote(draft.note) === null;

  return (
    <>
      <p className="text-sm text-muted-foreground">We'll try to send them a message with this reason and any details you add.</p>

      <div className="space-y-1.5">
        <div className="flex items-baseline justify-between gap-2">
          <Label htmlFor={`${ids}-reason`}>Reason</Label>
          <span className="text-xs text-muted-foreground">Required</span>
        </div>
        <select
          id={`${ids}-reason`}
          required
          value={draft.reason ?? ''}
          onChange={(e) => onChange({ ...draft, reason: e.target.value as SuspensionReason })}
          disabled={disabled}
          className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <option value="" disabled>Choose a reason</option>
          {keysOf(SUSPENSION_REASONS).map((r) => <option key={r} value={r}>{capitalize(SUSPENSION_REASONS[r])}</option>)}
        </select>
      </div>

      <div className="space-y-2">
        <Label id={`${ids}-context`}>Context</Label>
        <RadioGroup
          aria-labelledby={`${ids}-context`}
          value={draft.qualifier ?? 'none'}
          onValueChange={(v) => onChange({ ...draft, qualifier: v === 'none' ? undefined : v as SuspensionQualifier })}
          disabled={disabled}
        >
          {(['none', ...keysOf(SUSPENSION_QUALIFIERS)] as const).map((q) => (
            <div key={q} className="flex items-center gap-2">
              <RadioGroupItem value={q} id={`${ids}-${q}`} />
              <Label htmlFor={`${ids}-${q}`} className="font-normal">{QUALIFIER_LABELS[q]}</Label>
            </div>
          ))}
        </RadioGroup>
      </div>

      <div className="flex items-center gap-2">
        <Checkbox
          id={`${ids}-warn`}
          checked={draft.banWarning}
          onCheckedChange={(v) => onChange({ ...draft, banWarning: v === true })}
          disabled={disabled}
        />
        <Label htmlFor={`${ids}-warn`}>Warn that a future violation means a ban</Label>
      </div>

      <div className="space-y-1.5">
        <div className="flex items-baseline justify-between gap-2">
          <Label htmlFor={`${ids}-note`}>Note to the person ({noteRequired ? 'required' : 'optional'})</Label>
          <span id={`${ids}-count`} className={cn('text-xs tabular-nums', tooLong ? 'font-medium text-destructive' : 'text-muted-foreground')}>
            {used}/{SUSPENSION_NOTE_MAX}
          </span>
        </div>
        {/* No maxLength: it counts UTF-16 units, so it would cut an emoji-heavy note short. */}
        <Textarea
          id={`${ids}-note`}
          dir="auto"
          rows={4}
          autoComplete="off"
          value={draft.note}
          onChange={(e) => onChange({ ...draft, note: e.target.value })}
          disabled={disabled}
          required={noteRequired}
          aria-invalid={tooLong}
          aria-describedby={`${ids}-problem ${ids}-count ${ids}-hint`}
        />
        {/* Rendered even when empty: a live region is only announced if it was there before its text. */}
        <p id={`${ids}-problem`} role="status" className={cn('text-sm', tooLong && 'text-destructive')}>
          {tooLong ? `Shorten the note to ${SUSPENSION_NOTE_MAX} characters.`
            : missing ? 'Say why here. With Other, the note is the only reason they get.' : null}
        </p>
        <p id={`${ids}-hint`} className="text-xs text-muted-foreground">
          Goes in the message to them, and is kept in this account's history for a year. Don't say who reported them.
          Leave out video links and symbols like ** or ~~, which the Divine app reformats.
        </p>
      </div>
    </>
  );
}
