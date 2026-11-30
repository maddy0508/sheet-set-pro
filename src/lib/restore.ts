import type { AppState } from '@/data/types';
import type { WriteOutcome } from '@/data/writeQueue';
import { prepareRestore, type WorkspaceBackup } from './backup';

export type RestoreOutcome = { ok: true } | { ok: false; message: string };

export type RestoreDeps = {
  /** The workspace as it is now. */
  current: () => AppState;
  mode: () => 'local' | 'remote';
  /** False while the workspace is still being read from the database. */
  ready: () => boolean;
  /** Applies a workspace through the store's single write path. */
  apply: (state: AppState) => Promise<WriteOutcome>;
};

/**
 * A restore reports success only once the workspace has been written.
 *
 * `commit` applies a change to the screen and writes it afterwards; a restore that returned
 * as soon as the screen changed would tell the operator the workspace was restored while the
 * database was still deciding. The runner therefore awaits the write, and reports what the
 * write said. One restore runs at a time: a second submission while the first is in flight
 * is refused rather than queued behind it.
 */
export function createRestoreRunner(deps: RestoreDeps) {
  let inFlight = false;

  return async function restore(backup: WorkspaceBackup): Promise<RestoreOutcome> {
    if (inFlight) {
      return { ok: false, message: 'A restore is already running. Wait for it to finish before starting another.' };
    }
    // Before the workspace has loaded, "what this workspace holds" is unknown: the restore
    // would be judged against an empty one and would write into the wrong business.
    if (!deps.ready()) {
      return { ok: false, message: 'The workspace is still loading. Wait for it to finish, then restore again.' };
    }

    const prepared = prepareRestore(deps.current(), backup, deps.mode());
    if (!prepared.ok) return { ok: false, message: prepared.message };

    inFlight = true;
    try {
      const written = await deps.apply(prepared.state);
      return written.ok ? { ok: true } : { ok: false, message: written.message };
    } finally {
      inFlight = false;
    }
  };
}
