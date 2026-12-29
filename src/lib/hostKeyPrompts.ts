import type { HostKeyDecision, HostKeyPromptRequest } from '../types/index.ts';

type Respond = (requestId: string, decision: HostKeyDecision) => Promise<boolean>;

/** Appends the requests that are not queued yet, keeping the original order. */
export function queuePrompts(
  queue: HostKeyPromptRequest[],
  incoming: HostKeyPromptRequest[]
): HostKeyPromptRequest[] {
  const known = new Set(queue.map((p) => p.request_id));
  const added = incoming.filter((p) => !known.has(p.request_id));
  return added.length === 0 ? queue : [...queue, ...added];
}

export function removePrompt(queue: HostKeyPromptRequest[], requestId: string): HostKeyPromptRequest[] {
  return queue.filter((p) => p.request_id !== requestId);
}

/**
 * Sends the decision, then drops the request. An undelivered decision means the request is
 * already over (answered elsewhere or expired): it is dropped too, or it would block the queue.
 * The request is kept when the call itself fails.
 */
export async function answerPrompt(
  requestId: string,
  decision: HostKeyDecision,
  respond: Respond,
  drop: (requestId: string) => void
): Promise<void> {
  await respond(requestId, decision);
  drop(requestId);
}

export interface PromptRejecterDeps {
  getPending: () => Promise<HostKeyPromptRequest[]>;
  respond: Respond;
  /** Calls back for each new request; resolves with the function that stops listening. */
  listen: (onPrompt: (prompt: HostKeyPromptRequest) => void) => Promise<() => void>;
  onError: (err: unknown) => void;
}

/** Rejects every pending or new request until the returned function is called. */
export function startRejectingPrompts({ getPending, respond, listen, onError }: PromptRejecterDeps): () => void {
  let disposed = false;
  let unlisten: (() => void) | undefined;

  const reject = async (requestId: string) => {
    try {
      await respond(requestId, 'reject');
    } catch (err) {
      // The backend rejects unanswered prompts by itself after its timeout.
      onError(err);
    }
  };

  const rejectPending = async () => {
    const pending = await getPending();
    // Stopped meanwhile: the recovered dialog now shows these requests.
    if (disposed) return;
    await Promise.all(pending.map((p) => reject(p.request_id)));
  };

  // Independent of the listener: pending requests are rejected even if it cannot register.
  rejectPending().catch(onError);
  listen((prompt) => {
    if (!disposed) void reject(prompt.request_id);
  })
    .then((un) => {
      if (disposed) return un();
      unlisten = un;
      // Requests emitted while the listener was being registered.
      return rejectPending();
    })
    .catch(onError);

  return () => {
    disposed = true;
    unlisten?.();
  };
}
