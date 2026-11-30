import type { AppState, ActivityEvent } from '@/data/types';
import { COLLECTION_ORDER, type CollectionKey } from '@/data/persistence';

/**
 * A whole-workspace backup.
 *
 * The backup is the workspace as the application holds it, so a restore is exact rather
 * than a re-import that could drift: records keep their ids and the references between
 * them.
 *
 * The checksum is an accidental-corruption check. It catches a file that was truncated in
 * transit, mangled by a sync client, or hand-edited by mistake. It is not a signature and
 * not authentication: the algorithm is in this file, so anyone who deliberately changes a
 * backup can recompute the checksum and it will match again. Nothing here proves where a
 * file came from or that its contents are true — only that it is the file that was written,
 * as far as an accident goes.
 *
 * It is also a different mechanism from the domain `fingerprint`, which identifies a roof
 * geometry or a document's content for comparison, and from the operator approval record
 * that names the geometry and calculation an approval was given for. Those answer "is this
 * the same roof?" and "what did the operator approve?"; this answers "did the file survive
 * the trip intact?".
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
 * FNV-1a over the JSON text — a cheap corruption check, not a signature. `fingerprint` in
 * the domain refuses non-integers and a workspace legitimately holds fractional values (a
 * 0.42 mm thickness), so the backup hashes its own text rather than reusing it. A person
 * who edits a backup can recompute this value; it is here to catch accidents.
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

/**
 * Referential integrity: a restored workspace must not contain a record that points at
 * something the backup does not hold, or at something on a different job.
 *
 * The inventory is the whole domain model, not a sample of it:
 *
 * | From | Field | To | Required | Same job |
 * | --- | --- | --- | --- | --- |
 * | job | customerId | customer | yes | — |
 * | job | profileId | catalogue profile | no (null allowed) | — |
 * | plane, flashing, evidence, measurement, estimate, quote, invoice, payment, snapshot | jobId | job | yes | — |
 * | measurement | evidenceId | evidence | yes | yes |
 * | invoice | quoteId | quote | no | yes |
 * | invoice | supersededByInvoiceId | invoice | no | yes, and not itself |
 * | allocation | paymentId, invoiceId | payment, invoice | yes | the two must share a job |
 *
 * Payments are also checked for a duplicate `idempotencyKey`, which is what stops the same
 * receipt being recorded twice.
 *
 * Activity events are deliberately not checked against their subject: a customer can be
 * deleted, and the log of what happened to them is history, not a dangling reference.
 */
function checkReferences(state: AppState): string[] {
  const problems: string[] = [];
  const index = <T extends { id: string }>(rows: T[]) => new Map(rows.map((row) => [row.id, row]));

  const customers = index(state.customers);
  const jobs = index(state.jobs);
  const catalogue = index(state.catalogue);
  const evidence = index(state.evidence);
  const revisions = index(state.geometryRevisions);
  const snapshots = index(state.snapshots);
  const quotes = index(state.quotes);
  const invoices = index(state.invoices);
  const payments = index(state.payments);

  state.jobs.forEach((job, at) => {
    const where = `jobs[${at}] ${job.jobNumber}`;
    if (!customers.has(job.customerId)) {
      problems.push(`${where} names customer ${job.customerId}, which is not in the backup.`);
    }
    if (job.profileId !== null && !catalogue.has(job.profileId)) {
      problems.push(`${where} names catalogue profile ${job.profileId}, which is not in the backup.`);
    }
    // An approval names a revision and a calculation. A restore that dropped either would turn a
    // specific approval into a claim that cannot be checked.
    // A backup written before the binding existed has no field at all, which reads as no binding.
    const approvedRevisionId = job.operatorApprovedRevisionId ?? null;
    const approvedSnapshotId = job.operatorApprovedSnapshotId ?? null;
    if (approvedRevisionId !== null) {
      const revision = revisions.get(approvedRevisionId);
      if (!revision) {
        problems.push(`${where} is approved against revision ${approvedRevisionId}, which is not in the backup.`);
      } else if (revision.jobId !== job.id) {
        problems.push(`${where} is approved against revision ${approvedRevisionId}, which belongs to another job.`);
      }
    }
    if (approvedSnapshotId !== null) {
      const snapshot = snapshots.get(approvedSnapshotId);
      if (!snapshot) {
        problems.push(`${where} is approved against calculation ${approvedSnapshotId}, which is not in the backup.`);
      } else if (snapshot.jobId !== job.id) {
        problems.push(`${where} is approved against calculation ${approvedSnapshotId}, which belongs to another job.`);
      }
    }
  });

  const requireJob = (collection: string, at: number, label: string, jobId: string) => {
    if (!jobs.has(jobId)) {
      problems.push(`${collection}[${at}]${label} belongs to job ${jobId}, which is not in the backup.`);
    }
  };

  state.planes.forEach((plane, at) => requireJob('planes', at, ` ${plane.ref}`, plane.jobId));
  state.flashings.forEach((flashing, at) => requireJob('flashings', at, ` ${flashing.kind}`, flashing.jobId));
  state.evidence.forEach((record, at) => requireJob('evidence', at, '', record.jobId));
  state.estimates.forEach((estimate, at) => requireJob('estimates', at, '', estimate.jobId));
  state.quotes.forEach((quote, at) => requireJob('quotes', at, ` ${quote.number}`, quote.jobId));
  state.payments.forEach((payment, at) => requireJob('payments', at, '', payment.jobId));
  state.snapshots.forEach((snapshot, at) => requireJob('snapshots', at, '', snapshot.jobId));

  state.measurements.forEach((measurement, at) => {
    requireJob('measurements', at, '', measurement.jobId);
    const cited = evidence.get(measurement.evidenceId);
    if (!cited) {
      problems.push(
        `measurements[${at}] cites evidence ${measurement.evidenceId}, which is not in the backup.`,
      );
    } else if (cited.jobId !== measurement.jobId) {
      problems.push(
        `measurements[${at}] belongs to job ${measurement.jobId} but cites evidence ${measurement.evidenceId}, which belongs to job ${cited.jobId}.`,
      );
    }
  });

  state.invoices.forEach((invoice, at) => {
    const where = `invoices[${at}] ${invoice.number}`;
    requireJob('invoices', at, ` ${invoice.number}`, invoice.jobId);

    if (invoice.quoteId !== null) {
      const quote = quotes.get(invoice.quoteId);
      if (!quote) {
        problems.push(`${where} names quote ${invoice.quoteId}, which is not in the backup.`);
      } else if (quote.jobId !== invoice.jobId) {
        problems.push(`${where} names quote ${invoice.quoteId}, which belongs to another job.`);
      }
    }

    if (invoice.supersededByInvoiceId !== null) {
      if (invoice.supersededByInvoiceId === invoice.id) {
        problems.push(`${where} names itself as the invoice that superseded it.`);
      } else {
        const replacement = invoices.get(invoice.supersededByInvoiceId);
        if (!replacement) {
          problems.push(
            `${where} is superseded by ${invoice.supersededByInvoiceId}, which is not in the backup.`,
          );
        } else if (replacement.jobId !== invoice.jobId) {
          problems.push(
            `${where} is superseded by ${invoice.supersededByInvoiceId}, which belongs to another job.`,
          );
        }
      }
    }
  });

  state.allocations.forEach((allocation, at) => {
    const payment = payments.get(allocation.paymentId);
    const invoice = invoices.get(allocation.invoiceId);
    if (!payment) {
      problems.push(`allocations[${at}] cites payment ${allocation.paymentId}, which is not in the backup.`);
    }
    if (!invoice) {
      problems.push(`allocations[${at}] cites invoice ${allocation.invoiceId}, which is not in the backup.`);
    }
    if (payment && invoice && payment.jobId !== invoice.jobId) {
      problems.push(
        `allocations[${at}] pays invoice ${invoice.id} on job ${invoice.jobId} from payment ${payment.id} on job ${payment.jobId}: an allocation cannot cross jobs.`,
      );
    }
  });

  const keyed = new Map<string, string>();
  for (const payment of state.payments) {
    const first = keyed.get(payment.idempotencyKey);
    if (first && first !== payment.id) {
      problems.push(
        `payments ${first} and ${payment.id} share idempotency key ${payment.idempotencyKey}: one receipt recorded twice.`,
      );
    }
    keyed.set(payment.idempotencyKey, payment.id);
  }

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
 * The declared counts must describe the file exactly: every collection present, no
 * collection invented, every value a whole number of records, and every value equal to the
 * records actually in the file. A missing count is not read as zero — a file that does not
 * say how much it holds cannot be checked.
 */
function checkCounts(declared: unknown, actual: BackupCounts): BackupCounts | string {
  if (!isRecord(declared)) {
    return 'The backup has no counts, so the number of records it holds cannot be checked against what it says.';
  }

  const problems: string[] = [];
  for (const collection of COLLECTION_ORDER) {
    if (!(collection in declared)) problems.push(`counts has no ${collection} entry.`);
  }
  for (const key of Object.keys(declared)) {
    if (!COLLECTION_ORDER.includes(key as CollectionKey)) {
      problems.push(`counts names ${key}, which is not a collection this build stores.`);
    }
  }
  for (const collection of COLLECTION_ORDER) {
    if (!(collection in declared)) continue;
    const value = declared[collection];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      problems.push(`counts.${collection} is ${JSON.stringify(value)}, which is not a whole number of records.`);
    } else if (value !== actual[collection]) {
      problems.push(`counts.${collection} is ${value} but the backup holds ${actual[collection]}.`);
    }
  }
  if (problems.length > 0) return problems.join(' ');

  return actual;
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

  // The browser keeps only a workspace at its own version; anything else is discarded on the
  // next load, which would undo the restore without saying so.
  if (state.version !== 1) {
    return { ok: false, problems: ['The backup holds a workspace this build cannot keep (state version).'] };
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
        'The checksum does not match the contents: this is not the file that was written. It may have been truncated or changed after export.',
      ],
    };
  }

  const actual = countRecords(restored);
  const counts = checkCounts(parsed.counts, actual);
  if (typeof counts === 'string') return { ok: false, problems: [counts] };

  const warnings: string[] = [];
  if (typeof parsed.exportedAt !== 'string') warnings.push('The backup does not say when it was written.');

  return {
    ok: true,
    warnings,
    backup: {
      format: BACKUP_FORMAT,
      version,
      exportedAt: typeof parsed.exportedAt === 'string' ? parsed.exportedAt : 'unknown',
      counts,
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
  // Catalogue profiles are configuration and may be replaced. Everything else is history
  // the database will not delete — including the activity log, whose delete trigger refuses
  // every row — so a restore that replaced any of it would fail at the database. The log
  // counts even though it holds no business records: a workspace where the operator has
  // changed a setting already has an event, and that event cannot be removed.
  const held = COLLECTION_ORDER.filter(
    (collection) => collection !== 'catalogue' && state[collection].length > 0,
  );
  if (held.length === 0) return null;
  return `This workspace already holds records (${held.join(', ')}). Restoring replaces the workspace, and the database keeps issued documents, payments, measurement evidence and the activity log permanently. Restore into an empty workspace instead.`;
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
  // The log holds the newest 500 events, as it does everywhere else in the application
  // (`withActivity`, and the 500-row read in `loadWorkspace`). A backup cannot hold more
  // than that, so the only event this can displace is the oldest one it carries.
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
