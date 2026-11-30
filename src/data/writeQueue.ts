import type { AppState } from './types';

/**
 * The result of one write. A write that fails is reported to the caller that made it; a
 * caller that ignores the result behaves exactly as before, because the failure is still
 * surfaced through the store's sync status and its rollback.
 */
export type WriteOutcome = { ok: true } | { ok: false; message: string };

export type WriteQueue = {
  /** Queue one write. Resolves once that write has been applied or has failed. */
  enqueue(before: AppState, after: AppState): Promise<WriteOutcome>;
  /** Resolves when every write queued so far has settled. */
  settled(): Promise<void>;
};

/**
 * Serialises writes so they reach the database in the order the operator made them, and
 * gives each caller a promise for its own write. The queue itself never rejects: a failed
 * write is reported as an outcome so the next write still runs.
 */
export function createWriteQueue(
  write: (before: AppState, after: AppState) => Promise<void>,
): WriteQueue {
  let tail: Promise<unknown> = Promise.resolve();

  return {
    enqueue(before, after) {
      const run = tail.then(async (): Promise<WriteOutcome> => {
        try {
          await write(before, after);
          return { ok: true };
        } catch (error) {
          return { ok: false, message: error instanceof Error ? error.message : String(error) };
        }
      });
      tail = run;
      return run;
    },
    async settled() {
      await tail;
    },
  };
}

export type OptimisticCommitDeps = {
  read: () => AppState;
  /** Shows a workspace on screen. */
  present: (state: AppState) => void;
  remote: () => boolean;
  queue: WriteQueue;
  nextTicket: () => number;
  isLatest: (ticket: number) => boolean;
  onSaving: () => void;
  onSaved: () => void;
  onFailed: (message: string) => void;
  /** Re-reads the workspace from the database after a failed write. */
  reload: () => void;
};

/**
 * Applies a change immediately, then writes it, and settles the promise when the write has
 * been confirmed or refused.
 *
 * A refused write puts the previous workspace back — unless a later change has already
 * superseded this one, in which case rolling back would undo work the operator has done
 * since — and re-reads the database, so the screen never shows a save that did not happen.
 */
export function createOptimisticCommit(deps: OptimisticCommitDeps) {
  return (updater: (previous: AppState) => AppState): Promise<WriteOutcome> => {
    const before = deps.read();
    const after = updater(before);
    if (after === before) return Promise.resolve({ ok: true });

    deps.present(after);
    if (!deps.remote()) return Promise.resolve({ ok: true });

    const ticket = deps.nextTicket();
    deps.onSaving();

    return deps.queue.enqueue(before, after).then((outcome) => {
      if (outcome.ok) {
        if (deps.isLatest(ticket)) deps.onSaved();
        return outcome;
      }

      if (deps.isLatest(ticket)) deps.present(before);
      deps.onFailed(outcome.message);
      deps.reload();
      return outcome;
    });
  };
}
