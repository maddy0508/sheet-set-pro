import type { AppState, ActivityEvent } from '@/data/types';
import { COLLECTION_ORDER, type CollectionKey } from '@/data/persistence';

/**
 * A whole-workspace backup.
 *
 * The backup is the workspace as the application holds it, so a restore is exact rather
 * than a re-import that could drift: records keep their ids and the references between
 * them. The checksum covers the payload and detects a truncated or edited file; it does
 * not prove the records are correct, only that the file is the one that was written.
 */

export const BACKUP_FORMAT = 'sheet-set-pro.workspace';
export const BACKUP_VERSION = 1;

/** Collections an older build wrote that this one no longer stores. Named so a file that
 * carries them is refused with the reason, never trimmed and restored as if complete. */
const RETIRED_COLLECTIONS = ['supplierExports', 'supplierOrders'] as const;

export type BackupCounts = Record<string, number>;

export type WorkspaceBackup = {
  format: typeof BACKUP_FORMAT;
  version: number;
  exportedAt: string;
  counts: BackupCounts;
  checksum: string;
  state: AppState;
};

export type BackupReadResult =
  | { ok: true; backup: WorkspaceBackup; warnings: string[] }
  | { ok: false; problems: string[] };

export type RestoreResult = { ok: true; state: AppState } | { ok: false; message: string };

const uid = () =>
  typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `id-${Date.now()}-${Math.random().toString(16).slice(2)}`;

/**
 * FNV-1a over the JSON text. `fingerprint` in the domain refuses non-integers, and a
 * workspace legitimately holds fractional values (a 0.42 mm thickness), so the backup
 * hashes its own text instead.
 */
function checksumOf(payload: unknown): string {
  const text = JSON.stringify(payload);
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= BigInt(text.charCodeAt(index));
    hash = (hash * prime) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, '0');
}

function pickRecords(state: AppState): Record<string, unknown[]> {
  const records: Record<string, unknown[]> = {};
  for (const collection of COLLECTION_ORDER) records[collection] = state[collection];
  return records;
}

function checksumFor(state: AppState): string {
  return checksumOf({ company: state.company, records: pickRecords(state) });
}

function countRecords(state: AppState): BackupCounts {
  const counts: BackupCounts = {};
  for (const collection of COLLECTION_ORDER) counts[collection] = state[collection].length;
  return counts;
}

export function createBackup(state: AppState, exportedAt = new Date().toISOString()): WorkspaceBackup {
  // Structured clone so a later edit to the live workspace cannot alter the backup in hand.
  const copy = JSON.parse(JSON.stringify(state)) as AppState;
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt,
    counts: countRecords(copy),
    checksum: checksumFor(copy),
    state: copy,
  };
}

export function backupJson(backup: WorkspaceBackup): string {
  return JSON.stringify(backup, null, 2);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Referential integrity: a restored workspace must not contain records that point nowhere. */
function checkReferences(state: AppState): string[] {
  const problems: string[] = [];
  const ids = (collection: CollectionKey) => new Set(state[collection].map((row) => row.id));

  const customers = ids('customers');
  const jobs = ids('jobs');
  const evidence = ids('evidence');
  const invoices = ids('invoices');
  const payments = ids('payments');

  state.jobs.forEach((job, index) => {
    if (!customers.has(job.customerId)) {
      problems.push(`jobs[${index}] ${job.jobNumber} names customer ${job.customerId}, which is not in the backup.`);
    }
  });
  state.planes.forEach((plane, index) => {
    if (!jobs.has(plane.jobId)) {
      problems.push(`planes[${index}] ${plane.ref} belongs to job ${plane.jobId}, which is not in the backup.`);
    }
  });
  state.flashings.forEach((flashing, index) => {
    if (!jobs.has(flashing.jobId)) {
      problems.push(`flashings[${index}] ${flashing.kind} belongs to job ${flashing.jobId}, which is not in the backup.`);
    }
  });
  state.evidence.forEach((record, index) => {
    if (!jobs.has(record.jobId)) {
      problems.push(`evidence[${index}] belongs to job ${record.jobId}, which is not in the backup.`);
    }
  });
  state.measurements.forEach((measurement, index) => {
    if (!jobs.has(measurement.jobId)) {
      problems.push(`measurements[${index}] belongs to job ${measurement.jobId}, which is not in the backup.`);
    }
    if (!evidence.has(measurement.evidenceId)) {
      problems.push(`measurements[${index}] cites evidence ${measurement.evidenceId}, which is not in the backup.`);
    }
  });
  state.estimates.forEach((estimate, index) => {
    if (!jobs.has(estimate.jobId)) {
      problems.push(`estimates[${index}] belongs to job ${estimate.jobId}, which is not in the backup.`);
    }
  });
  state.quotes.forEach((quote, index) => {
    if (!jobs.has(quote.jobId)) {
      problems.push(`quotes[${index}] ${quote.number} belongs to job ${quote.jobId}, which is not in the backup.`);
    }
  });
  state.invoices.forEach((invoice, index) => {
    if (!jobs.has(invoice.jobId)) {
      problems.push(`invoices[${index}] ${invoice.number} belongs to job ${invoice.jobId}, which is not in the backup.`);
    }
  });
  state.payments.forEach((payment, index) => {
    if (!jobs.has(payment.jobId)) {
      problems.push(`payments[${index}] belongs to job ${payment.jobId}, which is not in the backup.`);
    }
  });
  state.allocations.forEach((allocation, index) => {
    if (!payments.has(allocation.paymentId)) {
      problems.push(`allocations[${index}] cites payment ${allocation.paymentId}, which is not in the backup.`);
    }
    if (!invoices.has(allocation.invoiceId)) {
      problems.push(`allocations[${index}] cites invoice ${allocation.invoiceId}, which is not in the backup.`);
    }
  });
  state.snapshots.forEach((snapshot, index) => {
    if (!jobs.has(snapshot.jobId)) {
      problems.push(`snapshots[${index}] belongs to job ${snapshot.jobId}, which is not in the backup.`);
    }
  });
  return problems;
}

/** Every record needs an id, and no collection may hold the same id twice. */
function checkRecordShape(state: AppState): string[] {
  const problems: string[] = [];
  for (const collection of COLLECTION_ORDER) {
    const seen = new Set<string>();
    state[collection].forEach((row: unknown, index) => {
      if (!isRecord(row)) {
        problems.push(`${collection}[${index}] is not a record.`);
        return;
      }
      if (typeof row.id !== 'string' || row.id === '') {
        problems.push(`${collection}[${index}] has no id.`);
        return;
      }
      if (seen.has(row.id)) {
        problems.push(`${collection} holds id ${row.id} more than once.`);
      }
      seen.add(row.id);
    });
  }
  return problems;
}

/**
 * Reads a backup file. Anything that is not exactly a backup this application wrote is
 * refused: a partial restore is worse than no restore, because it looks complete.
 */
export function readBackup(text: string): BackupReadResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (cause) {
    return {
      ok: false,
      problems: [`The file is not JSON: ${cause instanceof Error ? cause.message : String(cause)}`],
    };
  }

  if (!isRecord(parsed)) return { ok: false, problems: ['The file does not contain a backup object.'] };
  if (parsed.format !== BACKUP_FORMAT) {
    return { ok: false, problems: [`This is not a Sheet Set Pro backup (format ${String(parsed.format)}).`] };
  }

  const version = typeof parsed.version === 'number' ? parsed.version : 0;
  if (!Number.isInteger(version) || version < 1) {
    return {
      ok: false,
      problems: ['The backup has no usable version number, so it cannot be checked against this build.'],
    };
  }
  if (version > BACKUP_VERSION) {
    return {
      ok: false,
      problems: [
        `The backup was written by a newer version of the application (backup version ${version}, this build reads ${BACKUP_VERSION}).`,
      ],
    };
  }

  const state = parsed.state;
  if (!isRecord(state)) return { ok: false, problems: ['The backup has no workspace state.'] };
  if (!isRecord(state.company)) return { ok: false, problems: ['The backup has no business settings.'] };

  const problems: string[] = [];
  for (const collection of COLLECTION_ORDER) {
    if (!Array.isArray(state[collection])) problems.push(`The backup has no ${collection} list.`);
  }
  if (problems.length > 0) return { ok: false, problems };

  const retired = RETIRED_COLLECTIONS.filter((collection) => collection in state);
  if (retired.length > 0) {
    return {
      ok: false,
      problems: retired.map(
        (collection) =>
          `The backup contains ${collection}, which this build does not store. Nothing was restored: a backup that carries records this application cannot keep would lose them silently.`,
      ),
    };
  }

  const unknown = Object.keys(state).filter(
    (key) => key !== 'version' && key !== 'company' && !COLLECTION_ORDER.includes(key as CollectionKey),
  );
  if (unknown.length > 0) {
    return {
      ok: false,
      problems: [
        `The backup contains data this build does not store (${unknown.join(', ')}). Nothing was restored, because those records could not be kept.`,
      ],
    };
  }

  const restored = state as unknown as AppState;
  problems.push(...checkRecordShape(restored), ...checkReferences(restored));
  if (problems.length > 0) return { ok: false, problems };

  const expected = parsed.checksum;
  if (typeof expected !== 'string' || expected === '') {
    return { ok: false, problems: ['The backup carries no checksum, so its contents cannot be verified.'] };
  }
  if (expected !== checksumFor(restored)) {
    return {
      ok: false,
      problems: [
        'The checksum does not match the contents: this file has been edited or truncated since it was written.',
      ],
    };
  }

  const counts = isRecord(parsed.counts) ? (parsed.counts as BackupCounts) : null;
  const actual = countRecords(restored);
  if (counts) {
    const mismatched = COLLECTION_ORDER.filter(
      (collection) => typeof counts[collection] === 'number' && counts[collection] !== actual[collection],
    );
    if (mismatched.length > 0) {
      return {
        ok: false,
        problems: mismatched.map(
          (collection) =>
            `${collection}: the file claims ${counts[collection]} record(s) but contains ${actual[collection]}.`,
        ),
      };
    }
  }

  const warnings: string[] = [];
  if (!counts) warnings.push('The backup records no counts; the records themselves were verified instead.');
  if (typeof parsed.exportedAt !== 'string') warnings.push('The backup does not say when it was written.');

  return {
    ok: true,
    warnings,
    backup: {
      format: BACKUP_FORMAT,
      version,
      exportedAt: typeof parsed.exportedAt === 'string' ? parsed.exportedAt : 'unknown',
      counts: counts ?? actual,
      checksum: expected,
      state: restored,
    },
  };
}

/**
 * Restoring replaces the workspace. In a shared workspace the database refuses to delete
 * issued documents, payments and calculations, so a restore over live records would fail
 * half way through: it is allowed only where there is nothing to lose.
 */
export function restoreBlocker(state: AppState, mode: 'local' | 'remote'): string | null {
  if (mode === 'local') return null;
  // Catalogue profiles are configuration and the activity log is append-only; both are
  // replaced by the backup's own copy. Everything else is history the database will not
  // delete, so a restore over it cannot succeed.
  const replaceable: CollectionKey[] = ['catalogue', 'activity'];
  const held = COLLECTION_ORDER.filter(
    (collection) => !replaceable.includes(collection) && state[collection].length > 0,
  );
  if (held.length === 0) return null;
  return `This workspace already holds records (${held.join(', ')}). Restoring replaces the workspace, and the database keeps issued documents, payments and calculations permanently. Restore into an empty workspace instead.`;
}

/**
 * The workspace a restore would produce, or the reason it may not happen.
 *
 * The caller applies the returned state through the store's single write path, so a
 * refused or failed restore leaves the workspace exactly as it was.
 */
export function prepareRestore(current: AppState, backup: WorkspaceBackup, mode: 'local' | 'remote'): RestoreResult {
  const blocker = restoreBlocker(current, mode);
  if (blocker) return { ok: false, message: blocker };

  // The backup may come from another installation; the business it belongs to is this one.
  const state: AppState = { ...backup.state, company: { ...backup.state.company, id: current.company.id } };
  const event: ActivityEvent = {
    id: uid(),
    at: new Date().toISOString(),
    type: 'workspace.restored',
    subjectType: 'company',
    subjectId: state.company.id,
    detail: `Restored from a backup written ${backup.exportedAt.slice(0, 10)}.`,
  };
  return { ok: true, state: { ...state, activity: [event, ...state.activity].slice(0, 500) } };
}

const SINGULAR: Record<string, string> = {
  customers: 'customer',
  catalogue: 'catalogue profile',
  jobs: 'job',
  planes: 'roof plane',
  flashings: 'flashing',
  evidence: 'evidence record',
  measurements: 'measurement',
  estimates: 'estimate',
  quotes: 'quote',
  invoices: 'invoice',
  payments: 'payment',
  allocations: 'allocation',
  snapshots: 'calculation',
  activity: 'activity event',
};

export function summariseBackup(backup: WorkspaceBackup): string {
  return COLLECTION_ORDER.filter((collection) => (backup.counts[collection] ?? 0) > 0)
    .map((collection) => {
      const count = backup.counts[collection];
      const name = count === 1 ? (SINGULAR[collection] ?? collection) : collection;
      return `${count} ${name}`;
    })
    .join(' · ');
}
