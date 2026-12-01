import { DEFAULT_GUTTER_OVERHANG_MM } from '@/domain/overhang';
import { createInitialState } from './seed';
import type { AppState } from './types';
import { classifySaveFailure, isNetworkFailure, isOnline } from './saveFailure';
import type { ConflictKind, SaveFailure } from './saveFailure';

export { isNetworkFailure, isOnline };

/**
 * Offline-first plumbing: a device copy of the workspace, and a queue of writes
 * that have not reached the database yet.
 *
 * The queue holds the same diff payload the online path sends, so replaying it
 * writes exactly the changes the operator made, in the order they made them.
 */

type Row = Record<string, unknown>;

export type SavePayload = {
  businessId: string;
  business: Row | null;
  upserts: Record<string, Row[]>;
  deletes: Record<string, string[]>;
};

export type QueuedSave = SavePayload & {
  id: string;
  queuedAt: string;
  label: string;
};

export type KeyValueStore = {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
};

export const CACHE_KEY = 'sheet-set-pro.workspace-cache.v1';
export const OUTBOX_KEY = 'sheet-set-pro.outbox.v1';

/** The queue is folded into one entry past this size, so storage cannot grow without bound. */
export const OUTBOX_FOLD_THRESHOLD = 25;

export type WorkspaceCache = {
  savedAt: string;
  businessId: string;
  state: AppState;
};

/** A browser without local storage (private mode, blocked storage) simply runs online-only. */
export function browserStore(): KeyValueStore | null {
  try {
    const probe = '__ssp_probe__';
    window.localStorage.setItem(probe, '1');
    window.localStorage.removeItem(probe);
    return window.localStorage;
  } catch {
    return null;
  }
}

const parse = <T>(raw: string | null): T | null => {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
};

/**
 * Fills in collections a workspace saved by an earlier build does not have.
 *
 * A missing collection is not an empty one: the page that reads it would throw and blank
 * the whole job, and the operator's own work would look lost. Every collection is a list,
 * so an absent or non-list value is replaced with the empty list it should have been.
 */
export function normaliseState(saved: AppState): AppState {
  const base = createInitialState();
  const merged = { ...base, ...saved } as AppState;
  const record = merged as unknown as Record<string, unknown>;
  for (const key of Object.keys(base) as (keyof AppState)[]) {
    if (Array.isArray(base[key]) && !Array.isArray(record[key])) record[key] = base[key];
  }
  // The gutter overhang became a stated setting with a per-plane override; a plane saved before
  // it has no override, which is what null means, and a job takes the default.
  merged.jobs = merged.jobs.map((job) => ({
    ...job,
    gutterOverhangMm: job.gutterOverhangMm ?? DEFAULT_GUTTER_OVERHANG_MM,
    // Absent means the operator has not recorded it, which is a real state — never a default.
    colour: job.colour ?? null,
    requiredBy: job.requiredBy ?? null,
    // Approvals recorded before they were bound to a revision and a calculation stay unbound:
    // they keep their timestamp and fingerprint, and no revision is invented for them.
    operatorApprovedRevisionId: job.operatorApprovedRevisionId ?? null,
    operatorApprovedSnapshotId: job.operatorApprovedSnapshotId ?? null,
  }));
  merged.planes = merged.planes.map((plane) => ({ ...plane, eaveOverhangMm: plane.eaveOverhangMm ?? null }));
  // Website and logo arrived with the editable business settings. A workspace saved before that
  // has neither, and "not recorded" is the truth for it: the document keeps using the bundled logo.
  merged.company = {
    ...base.company,
    ...merged.company,
    website: merged.company.website ?? null,
    logoDataUrl: merged.company.logoDataUrl ?? null,
  };

  // Catalogue verification added `archivedAt` and `verifiedAt`. A product saved before that has
  // neither, and every reader treats a non-null value as "archived", so the whole catalogue would
  // read as withdrawn. No timestamp means neither, which is what these records are.
  merged.catalogue = merged.catalogue.map((profile) => ({
    ...profile,
    archivedAt: profile.archivedAt ?? null,
    verifiedAt: profile.verifiedAt ?? null,
    // Category, weight, minimum length and technical notes arrived together. A product saved
    // before them has none of them, and "not recorded" is the truth: an empty value, never a guess.
    category: profile.category ?? '',
    weightKgPerM2: profile.weightKgPerM2 ?? null,
    minLengthMm: profile.minLengthMm ?? null,
    technicalNotes: profile.technicalNotes ?? '',
  }));
  return merged;
}

export function readCache(store: KeyValueStore | null): WorkspaceCache | null {
  if (!store) return null;
  const cached = parse<WorkspaceCache>(store.getItem(CACHE_KEY));
  if (!cached || !cached.state || cached.state.version !== 1) return null;
  if (!cached.state.company?.id) return null;
  return cached;
}

/**
 * Writes the device copy. Activity and calculation snapshots are the bulk of a
 * workspace and the least costly to trim if the browser refuses the full copy.
 */
export function writeCache(store: KeyValueStore | null, state: AppState, savedAt = new Date().toISOString()): string | null {
  if (!store) return null;
  const snapshot = (value: AppState): WorkspaceCache => ({
    savedAt,
    businessId: value.company.id,
    state: value,
  });

  try {
    store.setItem(CACHE_KEY, JSON.stringify(snapshot(state)));
    return savedAt;
  } catch {
    // Fall through to a trimmed copy.
  }

  try {
    const trimmed: AppState = {
      ...state,
      activity: state.activity.slice(0, 100),
      snapshots: state.snapshots.slice(0, 20),
    };
    store.setItem(CACHE_KEY, JSON.stringify(snapshot(trimmed)));
    return savedAt;
  } catch {
    return null;
  }
}

export function clearCache(store: KeyValueStore | null): void {
  try {
    store?.removeItem(CACHE_KEY);
  } catch {
    // Nothing to clean up.
  }
}

export function readOutbox(store: KeyValueStore | null): QueuedSave[] {
  if (!store) return [];
  const queue = parse<QueuedSave[]>(store.getItem(OUTBOX_KEY));
  return Array.isArray(queue) ? queue.filter((entry) => entry && entry.businessId) : [];
}

export function writeOutbox(store: KeyValueStore | null, queue: QueuedSave[]): QueuedSave[] {
  if (!store) return queue;
  try {
    if (queue.length === 0) store.removeItem(OUTBOX_KEY);
    else store.setItem(OUTBOX_KEY, JSON.stringify(queue));
  } catch {
    // A full or blocked store keeps the in-memory queue this session only.
  }
  return queue;
}

/** Names the parts of a save so a queued change can be described in the interface. */
export function describePayload(payload: SavePayload): string {
  const tables = [...new Set([...Object.keys(payload.upserts), ...Object.keys(payload.deletes)])];
  if (payload.business) tables.unshift('business settings');
  if (tables.length === 0) return 'No changes';
  if (tables.length === 1) return tables[0];
  return `${tables.slice(0, -1).join(', ')} and ${tables[tables.length - 1]}`;
}

const uid = () =>
  typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `q-${Date.now()}-${Math.random().toString(16).slice(2)}`;

/**
 * Combines queued payloads into one. Each payload is a diff, so later values for
 * the same row replace earlier ones and the folded payload means the same thing.
 */
export function foldQueue(queue: QueuedSave[]): QueuedSave[] {
  if (queue.length <= 1) return queue;

  const business = [...queue].reverse().find((entry) => entry.business)?.business ?? null;
  const rows = new Map<string, Map<string, Row | null>>();

  for (const entry of queue) {
    for (const [table, upserts] of Object.entries(entry.upserts)) {
      const bucket = rows.get(table) ?? new Map<string, Row | null>();
      for (const row of upserts) bucket.set(String(row.id), row);
      rows.set(table, bucket);
    }
    for (const [table, deletes] of Object.entries(entry.deletes)) {
      const bucket = rows.get(table) ?? new Map<string, Row | null>();
      for (const id of deletes) bucket.set(id, null);
      rows.set(table, bucket);
    }
  }

  const upserts: Record<string, Row[]> = {};
  const deletes: Record<string, string[]> = {};
  for (const [table, bucket] of rows) {
    const live = [...bucket.values()].filter((row): row is Row => row !== null);
    const removed = [...bucket.entries()].filter(([, row]) => row === null).map(([id]) => id);
    if (live.length > 0) upserts[table] = live;
    if (removed.length > 0) deletes[table] = removed;
  }

  if (!business && Object.keys(upserts).length === 0 && Object.keys(deletes).length === 0) return [];

  const oldest = queue[0];
  const entries = queue.reduce((sum, entry) => sum + Object.values(entry.upserts).flat().length, 0);
  return [
    {
      id: uid(),
      queuedAt: oldest.queuedAt,
      businessId: oldest.businessId,
      business,
      upserts,
      deletes,
      label: `${entries} pending change${entries === 1 ? '' : 's'}`,
    },
  ];
}

export function enqueue(store: KeyValueStore | null, payload: SavePayload, at = new Date().toISOString()): QueuedSave[] {
  const entry: QueuedSave = {
    ...payload,
    id: uid(),
    queuedAt: at,
    label: describePayload(payload),
  };
  const queue = [...readOutbox(store), entry];
  return writeOutbox(store, queue.length > OUTBOX_FOLD_THRESHOLD ? foldQueue(queue) : queue);
}

export function removeQueued(store: KeyValueStore | null, id: string): QueuedSave[] {
  return writeOutbox(
    store,
    readOutbox(store).filter((entry) => entry.id !== id),
  );
}

export function describeFailure(error: unknown): string {
  if (!error) return 'Unknown error.';
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  if (typeof error === 'object') {
    const record = error as { message?: string; details?: string; hint?: string; code?: string };
    const parts = [record.message, record.details, record.hint].filter(Boolean);
    if (parts.length > 0) return parts.join(' — ');
    if (record.code) return `Request failed (${record.code}).`;
  }
  return 'The database request failed.';
}

export type DrainOutcome = {
  sent: number;
  /** Changes the database had already applied; the replay was idempotent. */
  duplicates: number;
  remaining: QueuedSave[];
  conflicts: { label: string; kind: ConflictKind; reason: string }[];
  offline: boolean;
};

/**
 * What to do with a refused change. `preserved` means the work is now held as a conflict;
 * `applied` means the database already holds it and the acknowledgement was the only thing lost.
 */
export type ConflictDecision = 'preserved' | 'applied';

export type ConflictHandler = (entry: QueuedSave, failure: SaveFailure) => ConflictDecision | Promise<ConflictDecision>;

/**
 * Sends queued changes oldest first, stopping at the first transport failure so order is
 * preserved.
 *
 * A refused change is handed to `onConflict` before it leaves the queue: the handler keeps it,
 * and only then is it removed, so a refusal can never delete the operator's work. If the handler
 * itself fails the change stays in the queue and the drain stops, because a queue that dropped
 * work it could not preserve would be worse than one that waits.
 */
export async function drainOutbox(
  store: KeyValueStore | null,
  send: (payload: SavePayload) => Promise<void>,
  onConflict: ConflictHandler,
): Promise<DrainOutcome> {
  const conflicts: DrainOutcome['conflicts'] = [];
  let sent = 0;
  let duplicates = 0;
  let queue = readOutbox(store);

  while (queue.length > 0) {
    const entry = queue[0];
    try {
      await send(entry);
      sent += 1;
      queue = removeQueued(store, entry.id);
    } catch (error) {
      const failure = classifySaveFailure(error, entry);
      if (failure.kind === 'transient') {
        return { sent, duplicates, remaining: queue, conflicts, offline: true };
      }

      let decision: ConflictDecision;
      try {
        decision = await onConflict(entry, failure);
      } catch {
        return { sent, duplicates, remaining: queue, conflicts, offline: false };
      }

      queue = removeQueued(store, entry.id);
      if (decision === 'applied') {
        duplicates += 1;
        sent += 1;
        continue;
      }
      conflicts.push({
        label: entry.label,
        // classifySaveFailure never returns `duplicate`; withServerEvidence does, and it is only
        // reached from a handler, which answers `applied` instead of falling through to here.
        kind: failure.kind === 'duplicate' ? 'validation' : failure.kind,
        reason: failure.message,
      });
    }
  }

  return { sent, duplicates, remaining: queue, conflicts, offline: false };
}
