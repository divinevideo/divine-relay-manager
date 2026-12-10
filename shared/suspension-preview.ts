// ABOUTME: Why the suspend dialog's message preview could not be shown: the causes, their one wording,
// ABOUTME: and the line a moderator sends to the Relay Manager team. Fixed words, a number and a time only.

/** What the worker can report. It sends the cause, never a sentence, an error's text or a response body. */
export type WorkerPreviewFailure =
  /** moderation-service did not finish answering in time. */
  | { cause: 'timeout'; seconds: number }
  /** moderation-service answered with anything but 200. */
  | { cause: 'status'; status: number }
  /** moderation-service answered 200 without a message: an older one answers unknown paths that way. */
  | { cause: 'no_route' }
  /** The call to moderation-service failed before it finished answering. */
  | { cause: 'no_answer' }
  | { cause: 'no_credentials' }
  | { cause: 'database' }
  /** Anything else on relay-manager's side. */
  | { cause: 'internal' };

export type PreviewFailure =
  | WorkerPreviewFailure
  /** The worker itself refused the dialog's request, e.g. 404 from one older than the route. */
  | { cause: 'worker_status'; status: number }
  /** The dialog's request got no answer, being offline included. */
  | { cause: 'worker_no_answer' };

/** The worker's answer: the message, or why there is none. */
export type SuspensionPreviewAnswer = { text: string } | { unavailable: WorkerPreviewFailure };

/** The one wording of each cause, in both the moderator's line and the worker's log, so one finds the other. */
export function previewFailureText(failure: PreviewFailure): string {
  switch (failure.cause) {
    case 'timeout': return `moderation-service timed out after ${failure.seconds}s`;
    case 'status': return `moderation-service answered ${failure.status}`;
    case 'no_route': return 'moderation-service has no preview route';
    case 'no_answer': return 'no answer from moderation-service';
    case 'no_credentials': return 'relay-manager has no moderation-service credentials';
    case 'database': return 'relay-manager database error';
    case 'internal': return 'relay-manager error';
    case 'worker_status': return `relay-manager answered ${failure.status}`;
    case 'worker_no_answer': return 'no answer from relay-manager';
  }
}

/** The line to send to the Relay Manager team. `at` is when the failure arrived. */
export function previewReceipt(failure: PreviewFailure, at: Date): string {
  const minute = at.toISOString().slice(0, 16).replace('T', ' ');
  return `suspend-preview: ${previewFailureText(failure)}, ${minute} UTC`;
}

/** Reads the worker's `unavailable`. The result is built from known fields only; anything else is 'internal'. */
export function readPreviewFailure(value: unknown): WorkerPreviewFailure {
  if (typeof value === 'object' && value !== null) {
    const { cause, seconds, status } = value as { cause?: unknown; seconds?: unknown; status?: unknown };
    switch (cause) {
      case 'timeout':
        if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0) return { cause, seconds };
        break;
      case 'status':
        if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599) return { cause, status };
        break;
      case 'no_route': case 'no_answer': case 'no_credentials': case 'database':
        return { cause };
    }
  }
  return { cause: 'internal' };
}
