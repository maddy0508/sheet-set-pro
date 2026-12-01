import type { KeyValueStore, QueuedSave, SavePayload } from './offline';
import type { ConflictKind, SaveFailure } from './saveFailure';
import { commercialDraftsIn, type CommercialKind } from '@/domain/commercialRecovery';

/**
 * The operator's refused work, kept on the device.
 *
 * A queued change the database refuses is not deleted: it is moved here, whole, with the
 * database's reason and — when it could be read — the server's version beside it. Nothing
 * removes a conflict except an explicit decision, so a reload, a restart or a failed recovery
 * attempt cannot lose the work.
 */

export const CONFLICTS_KEY = 'sheet-set-pro.conflicts.v1';

/** Resolved conflicts are kept as the record of what was decided; the oldest fall off here. */
export const RESOLVED_CONFLICT_LIMIT = 10;

export type ConflictStatus = 'open' | 'reviewing' | 'resolved';
export type ConflictResolution = 'discarded' | 'reapplied' | 'rederived';

export type LocalProposal = {
  kind: 'geometry-revision' | 'commercial-draft' | 'other';
  /** The revision number the local work would have taken, when it was a roof revision. */
  revision: number | null;
  planeCount: number | null;
  slopeAreaMm2: number | null;
  fingerprint: string | null;
  outlinePoints: number | null;
  /** The tables the change wrote, named for the operator. */
  tables: string[];
  label: string;
  /** Set when the refused change carried a draft estimate or a draft quote. */
  commercial: CommercialSummary | null;
};

export type CommercialSummary = {
  kind: CommercialKind;
  /** "Estimate revision 3" or "Draft quote Q-0004". */
  label: string;
  lineCount: number;
  labourCents: number;
  totalCents: number;
};

export type ServerRevision = {
  id: string;
  revision: number;
  state: 'DRAFT' | 'ACCEPTED' | 'SUPERSEDED';
  fingerprint: string;
  planeCount: number | null;
  slopeAreaMm2: number | null;
  createdAt: string;
  acceptedAt: string | null;
};

/** What the database held when the conflict was found, so it can be read after it changes again. */
export type ServerState = {
  readAt: string;
  jobStatus: string | null;
  acceptedRevisionId: string | null;
  revisions: ServerRevision[];
};

export type QueuedConflict = {
  id: string;
  detectedAt: string;
  lastAttemptAt: string;
  attempts: number;
  status: ConflictStatus;
  kind: ConflictKind;
  /** The database's own words, kept verbatim. */
  reason: string;
  code: string | null;
  businessId: string;
  jobId: string | null;
  /** The complete change, exactly as it was queued. */
  payload: QueuedSave;
  local: LocalProposal;
  server: ServerState | null;
  resolution: ConflictResolution | null;
  resolvedAt: string | null;
  /** The revision the recovery created, when the work was reapplied. */
  resolvedRevisionId: string | null;
  note: string | null;
};

const uid = () =>
  typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `conflict-${Date.now()}-${Math.random().toString(16).slice(2)}`;

function isConflict(value: unknown): value is QueuedConflict {
  const record = value as QueuedConflict | null;
  return Boolean(
    record &&
      typeof record.id === 'string' &&
      typeof record.status === 'string' &&
      record.payload &&
      typeof record.payload === 'object' &&
      record.payload.businessId &&
      record.local,
  );
}

export function readConflicts(store: KeyValueStore | null): QueuedConflict[] {
  if (!store) return [];
  let raw: string | null = null;
  try {
    raw = store.getItem(CONFLICTS_KEY);
  } catch {
    return [];
  }
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isConflict) : [];
  } catch {
    // Corrupt storage is not a reason to throw: the queue still drains, and the operator can
    // see that nothing is held rather than the application blanking.
    return [];
  }
}

export function writeConflicts(store: KeyValueStore | null, conflicts: QueuedConflict[]): QueuedConflict[] {
  const kept = prune(conflicts);
  if (!store) return kept;
  try {
    if (kept.length === 0) store.removeItem(CONFLICTS_KEY);
    else store.setItem(CONFLICTS_KEY, JSON.stringify(kept));
  } catch {
    // A full or blocked store keeps the list for this session only; the caller still holds it.
  }
  return kept;
}

/** Unresolved conflicts are never dropped; only resolved ones age out. */
function prune(conflicts: QueuedConflict[]): QueuedConflict[] {
  const unresolved = conflicts.filter((conflict) => conflict.status !== 'resolved');
  const resolved = conflicts.filter((conflict) => conflict.status === 'resolved').slice(0, RESOLVED_CONFLICT_LIMIT);
  return [...unresolved, ...resolved];
}

export function unresolvedConflicts(conflicts: QueuedConflict[]): QueuedConflict[] {
  return conflicts.filter((conflict) => conflict.status !== 'resolved');
}

export function conflictsForJob(conflicts: QueuedConflict[], jobId: string): QueuedConflict[] {
  return unresolvedConflicts(conflicts).filter((conflict) => conflict.jobId === jobId);
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** The revision row a change carries, if it carries one. */
export function revisionRowOf(payload: SavePayload): Record<string, unknown> | null {
  return payload.upserts.roof_geometry_revisions?.[0] ?? null;
}

export function localProposalOf(payload: SavePayload): LocalProposal {
  const tables = [...Object.keys(payload.upserts), ...Object.keys(payload.deletes)];
  const row = revisionRowOf(payload);
  if (!row) {
    const commercial = commercialSummaryOf(payload);
    if (commercial) {
      return {
        kind: 'commercial-draft',
        revision: null,
        planeCount: null,
        slopeAreaMm2: null,
        fingerprint: null,
        outlinePoints: null,
        tables,
        label: commercial.label,
        commercial,
      };
    }
    return {
      kind: 'other',
      revision: null,
      planeCount: null,
      slopeAreaMm2: null,
      fingerprint: null,
      outlinePoints: null,
      tables,
      label: tables.length > 0 ? tables.join(', ') : 'No changes',
      commercial: null,
    };
  }

  const planes = Array.isArray(row.planes) ? row.planes.length : null;
  const outline = Array.isArray(row.outline) ? row.outline.length : null;
  const metrics = (row.metrics ?? {}) as { slopeAreaMm2?: unknown; planeCount?: unknown };
  return {
    kind: 'geometry-revision',
    revision: count(row.revision),
    planeCount: count(metrics.planeCount) ?? planes,
    slopeAreaMm2: count(metrics.slopeAreaMm2),
    fingerprint: text(row.fingerprint),
    outlinePoints: outline,
    tables,
    label: `Geometry revision ${count(row.revision) ?? '?'}`,
    commercial: null,
  };
}

/** A refused change that carried a draft estimate or draft quote, described in money. */
function commercialSummaryOf(payload: SavePayload): CommercialSummary | null {
  const [draft] = commercialDraftsIn(payload.upserts);
  if (!draft) return null;
  const lines = Array.isArray(draft.row.lines) ? (draft.row.lines as Record<string, unknown>[]) : [];
  const totals = (draft.row.totals ?? {}) as { totalCents?: unknown };
  const sum = lines.reduce((total, line) => {
    const qty = count(line.qtyMicro) ?? 0;
    const price = count(line.unitPriceCents) ?? 0;
    return total + Math.round((qty * price) / 1_000_000);
  }, 0);
  const labour = count(draft.row.labour_cents) ?? 0;
  const totalCents = count(totals.totalCents) ?? sum + labour;
  const revision = count(draft.row.revision);
  const number = text(draft.row.number);
  return {
    kind: draft.kind,
    label:
      draft.kind === 'estimate'
        ? `Estimate revision ${revision ?? '?'}`
        : `Draft quote ${number ?? `revision ${revision ?? '?'}`}`,
    lineCount: lines.length,
    labourCents: labour,
    totalCents,
  };
}

/**
 * Holds a refused change. A second failure of the same change counts the attempt rather than
 * storing the work twice, so a repeated replay cannot multiply the record.
 */
export function recordConflict(
  store: KeyValueStore | null,
  entry: QueuedSave,
  failure: SaveFailure,
  at = new Date().toISOString(),
): QueuedConflict {
  const existing = readConflicts(store);
  const same = existing.find(
    (conflict) => conflict.status !== 'resolved' && conflict.payload.id === entry.id,
  );
  if (same) {
    const next = {
      ...same,
      attempts: same.attempts + 1,
      lastAttemptAt: at,
      reason: failure.message || same.reason,
      code: failure.code ?? same.code,
    };
    writeConflicts(
      store,
      existing.map((conflict) => (conflict.id === same.id ? next : conflict)),
    );
    return next;
  }

  const record: QueuedConflict = {
    id: uid(),
    detectedAt: at,
    lastAttemptAt: at,
    attempts: 1,
    status: 'open',
    kind: failure.kind === 'duplicate' || failure.kind === 'transient' ? 'validation' : failure.kind,
    reason: failure.message || 'The database refused this change.',
    code: failure.code,
    businessId: entry.businessId,
    jobId: failure.jobIds[0] ?? null,
    payload: entry,
    local: localProposalOf(entry),
    server: null,
    resolution: null,
    resolvedAt: null,
    resolvedRevisionId: null,
    note: null,
  };
  writeConflicts(store, [...existing, record]);
  return record;
}

export function attachServerState(store: KeyValueStore | null, id: string, server: ServerState): QueuedConflict[] {
  const existing = readConflicts(store);
  return writeConflicts(
    store,
    existing.map((conflict) => (conflict.id === id ? { ...conflict, server } : conflict)),
  );
}

export function markReviewing(store: KeyValueStore | null, id: string, note?: string): QueuedConflict[] {
  const existing = readConflicts(store);
  return writeConflicts(
    store,
    existing.map((conflict) =>
      conflict.id === id && conflict.status !== 'resolved'
        ? { ...conflict, status: 'reviewing', note: note ?? conflict.note }
        : conflict,
    ),
  );
}

export function resolveConflict(
  store: KeyValueStore | null,
  id: string,
  resolution: ConflictResolution,
  extra: { note?: string; revisionId?: string; at?: string } = {},
): QueuedConflict[] {
  const existing = readConflicts(store);
  return writeConflicts(
    store,
    existing.map((conflict) =>
      conflict.id === id
        ? {
            ...conflict,
            status: 'resolved' as const,
            resolution,
            resolvedAt: extra.at ?? new Date().toISOString(),
            resolvedRevisionId: extra.revisionId ?? null,
            note: extra.note ?? conflict.note,
          }
        : conflict,
    ),
  );
}
