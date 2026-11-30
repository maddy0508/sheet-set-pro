import type { SavePayload } from './offline';
import type { ServerState } from './conflicts';

/**
 * What a refused write means.
 *
 * Not every failure is the same. A dropped connection is worth retrying; a revision the server
 * already holds is not, and retrying it would loop forever; a write the database has already
 * applied must not be reported as a conflict at all. The classification decides whether a
 * queued change is retried, dropped as already applied, or preserved for the operator.
 */

export type ConflictKind = 'revision' | 'stale' | 'validation';
export type FailureKind = ConflictKind | 'transient' | 'duplicate';

export type SaveFailure = {
  kind: FailureKind;
  /** The database's SQLSTATE, when it gave one. */
  code: string | null;
  message: string;
  /** Revision numbers the payload would have written. */
  revisionNumbers: number[];
  jobIds: string[];
};

export function isOnline(): boolean {
  return typeof navigator === 'undefined' ? true : navigator.onLine !== false;
}

const NETWORK_SIGNS = [
  'failed to fetch',
  'networkerror',
  'network request failed',
  'network error',
  'load failed',
  'fetch failed',
  'err_internet_disconnected',
  'err_network',
  'err_name_not_resolved',
  'etimedout',
  'econnrefused',
  'econnreset',
  'timed out',
  'timeout',
  'upstream connect error',
  'bad gateway',
  'service unavailable',
];

/**
 * Tells a transport failure (retry later, keep the change) apart from a refusal
 * (the database rejected the write, so retrying it unchanged cannot help).
 */
export function isNetworkFailure(error: unknown): boolean {
  if (!error) return false;
  if (!isOnline()) return true;
  const message = messageOf(error).toLowerCase();
  return NETWORK_SIGNS.some((sign) => message.includes(sign));
}

/** SQLSTATEs that mean "try the same write again", not "this write is wrong". */
const RETRYABLE_CODES = new Set([
  '40001', // serialization_failure
  '40P01', // deadlock_detected
  '57014', // query_canceled
  '55P03', // lock_not_available
  '53300', // too_many_connections
  '08000',
  '08001',
  '08003',
  '08004',
  '08006',
]);

/** Refusals that mean the record this change refers to is no longer the record it was built from. */
const STALE_CODES = new Set([
  '23503', // foreign_key_violation: the revision or calculation it named is gone
]);

const REVISION_MESSAGES = [
  /geometry revision.*(superseded|renumbered)/i,
  /superseded geometry revision/i,
  /roof_geometry_revisions/i,
];

function messageOf(error: unknown): string {
  if (!error) return '';
  if (typeof error === 'string') return error;
  if (error instanceof Error) {
    const extra = error as Error & { details?: string; hint?: string };
    return [error.message, extra.details, extra.hint].filter(Boolean).join(' — ');
  }
  if (typeof error === 'object') {
    const record = error as { message?: string; details?: string; hint?: string };
    return [record.message, record.details, record.hint].filter(Boolean).join(' — ');
  }
  return '';
}

function codeOf(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && code !== '' ? code : null;
}

function jobIdsIn(payload: SavePayload): string[] {
  const ids = new Set<string>();
  for (const rows of Object.values(payload.upserts)) {
    for (const row of rows) {
      const jobId = row.job_id ?? row.jobId;
      if (typeof jobId === 'string') ids.add(jobId);
    }
  }
  return [...ids];
}

/** The revision numbers a change would have written, so a conflict can name them. */
export function revisionNumbersIn(payload: SavePayload): number[] {
  const rows = payload.upserts.roof_geometry_revisions ?? [];
  return rows
    .map((row) => Number(row.revision))
    .filter((revision) => Number.isFinite(revision) && revision > 0);
}

export function classifySaveFailure(error: unknown, payload: SavePayload): SaveFailure {
  const code = codeOf(error);
  const message = messageOf(error);
  const revisionNumbers = revisionNumbersIn(payload);
  const jobIds = jobIdsIn(payload);
  const base = { code, message, revisionNumbers, jobIds };

  if (isNetworkFailure(error)) return { ...base, kind: 'transient' };
  if (code && RETRYABLE_CODES.has(code)) return { ...base, kind: 'transient' };

  if (code && STALE_CODES.has(code)) return { ...base, kind: 'stale' };

  // A revision number the server already holds, or a revision it has since superseded.
  if (revisionNumbers.length > 0 && (code === '23505' || REVISION_MESSAGES.some((pattern) => pattern.test(message)))) {
    return { ...base, kind: 'revision' };
  }

  // Everything else is a refusal retrying cannot fix: the data itself was rejected.
  return { ...base, kind: 'validation' };
}

/**
 * Distinguishes a resubmission the database already applied from a genuine clash.
 *
 * A queued revision carries the id this device gave it. If the server's revision with that
 * number has that same id, the write landed and only the acknowledgement was lost: replaying it
 * is idempotent, and telling the operator it conflicted would be a false alarm. A different id
 * under the same number is another device's revision, which is a real conflict.
 */
export function withServerEvidence(
  failure: SaveFailure,
  payload: SavePayload,
  server: ServerState | null,
): SaveFailure {
  if (failure.kind !== 'revision' || !server) return failure;

  const rows = payload.upserts.roof_geometry_revisions ?? [];
  if (rows.length === 0) return failure;

  const alreadyApplied = rows.every((row) =>
    server.revisions.some((revision) => revision.revision === Number(row.revision) && revision.id === String(row.id)),
  );
  return alreadyApplied ? { ...failure, kind: 'duplicate' } : failure;
}
