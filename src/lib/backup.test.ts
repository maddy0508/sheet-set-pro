import { describe, expect, it } from 'vitest';
import { createInitialState } from '@/data/seed';
import { COLLECTION_ORDER, diffState } from '@/data/persistence';
import type { AppState } from '@/data/types';
import {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  backupJson,
  createBackup,
  prepareRestore,
  readBackup,
  restoreBlocker,
  summariseBackup,
} from './backup';

const AT = '2026-11-29T00:00:00.000Z';

/** A workspace with one of everything the application stores, wired together. */
function workspace(): AppState {
  const base = createInitialState();
  return {
    ...base,
    company: { ...base.company, id: 'b1', displayName: 'Mitchell’s Metal Roofing' },
    customers: [
      {
        id: 'c1',
        name: 'Test Customer',
        contactName: 'Sam Test',
        email: 'sam@example.com',
        phone: '0400 000 000',
        address: '1 Test Street, Bendigo VIC 3550',
        notes: '',
        sourceType: 'TEST',
        createdAt: AT,
        updatedAt: AT,
      },
    ],
    jobs: [
      {
        id: 'j1',
        customerId: 'c1',
        jobNumber: 'J-0001',
        title: 'Test roof',
        siteAddress: '1 Test Street, Bendigo VIC 3550',
        status: 'measured',
        notes: '',
        sourceType: 'TEST',
        profileId: null,
        crsEpsg: 7855,
        operatorApproved: false,
        createdAt: AT,
        updatedAt: AT,
      },
    ],
    planes: [
      {
        id: 'p1',
        jobId: 'j1',
        ref: 'P1',
        xMm: 0,
        yMm: 0,
        widthMm: 6000,
        lengthMm: 3600,
        pitchMicrodeg: 22_500_000,
        fall: 'west',
        ridgeWidthMm: 6000,
      },
    ],
    flashings: [{ id: 'f1', jobId: 'j1', kind: 'ridge', lengthMm: 6000, note: '' }],
    evidence: [
      {
        id: 'e1',
        jobId: 'j1',
        sourceKind: 'manual',
        note: 'Tape measure',
        accuracyClaimMm: 5,
        accuracyBasis: 'operator_estimate',
        isVerified: false,
        createdAt: AT,
      },
    ],
    measurements: [
      {
        id: 'm1',
        jobId: 'j1',
        evidenceId: 'e1',
        kind: 'plane_width',
        label: 'Width',
        valueMm: 6000,
        toleranceMm: 5,
        grade: 'ESTIMATED',
        isActive: true,
        createdAt: AT,
      },
    ],
    snapshots: [
      {
        id: 's1',
        jobId: 'j1',
        createdAt: AT,
        inputFingerprint: 'in-1',
        outputFingerprint: 'out-1',
        engineVersion: '1.0.0',
        totalSheets: 12,
        totalSheetLengthMm: 43_200,
        areaMm2: 21_600_000,
        blockingIssues: 0,
        executedIn: 'client',
        isAuthoritative: false,
      },
    ],
    activity: [
      {
        id: 'a1',
        at: AT,
        type: 'job.created',
        subjectType: 'job',
        subjectId: 'j1',
        detail: 'Created.',
      },
    ],
  };
}

const TOTALS = { subtotalCents: 100_000, gstCents: 10_000, totalCents: 110_000 };

const QUOTE: AppState['quotes'][number] = {
  id: 'q1',
  jobId: 'j1',
  number: 'Q-0001',
  revision: 1,
  status: 'accepted',
  lines: [],
  totals: TOTALS,
  gstApplied: true,
  gstRateBp: 1000,
  issuedAt: AT,
  validUntil: null,
  fingerprint: 'quote-fp',
  geometryFingerprint: null,
  snapshot: null,
  createdAt: AT,
};

const INVOICE: AppState['invoices'][number] = {
  id: 'i1',
  jobId: 'j1',
  number: 'INV-0001',
  quoteId: 'q1',
  status: 'issued',
  lines: [],
  totals: TOTALS,
  gstRegisteredSnapshot: true,
  gstRateBp: 1000,
  issuedAt: AT,
  dueDate: null,
  voidReason: null,
  fingerprint: 'invoice-fp',
  geometryFingerprint: null,
  supersededByInvoiceId: null,
  snapshot: null,
  createdAt: AT,
};

const PAYMENT: AppState['payments'][number] = {
  id: 'pay1',
  jobId: 'j1',
  amountCents: 110_000,
  receivedAt: AT,
  method: 'bank_transfer',
  reference: 'EFT',
  idempotencyKey: 'key-1',
  createdAt: AT,
};

const ALLOCATION: AppState['allocations'][number] = {
  id: 'al1',
  paymentId: 'pay1',
  invoiceId: 'i1',
  amountCents: 110_000,
  createdAt: AT,
};

/** The workspace above, plus an accepted quote, an invoice for it, a payment and an allocation. */
function commercial(): AppState {
  const base = workspace();
  return {
    ...base,
    quotes: [QUOTE],
    invoices: [INVOICE],
    payments: [PAYMENT],
    allocations: [ALLOCATION],
  };
}

function problemsOf(state: AppState): string[] {
  const result = readBackup(backupJson(createBackup(state, AT)));
  return result.ok ? [] : result.problems;
}

describe('creating a backup', () => {
  it('records the format, a version and a count of every collection', () => {
    const backup = createBackup(workspace(), AT);
    expect(backup.format).toBe(BACKUP_FORMAT);
    expect(backup.version).toBe(BACKUP_VERSION);
    expect(backup.exportedAt).toBe(AT);
    for (const collection of COLLECTION_ORDER) {
      expect(backup.counts[collection]).toBe(backup.state[collection].length);
    }
    expect(backup.counts.jobs).toBe(1);
  });

  it('is a copy: editing the workspace afterwards does not change the backup', () => {
    const state = workspace();
    const backup = createBackup(state, AT);
    state.jobs.push({ ...state.jobs[0], id: 'j2', jobNumber: 'J-0002' });
    expect(backup.state.jobs).toHaveLength(1);
  });

  it('summarises what the file holds', () => {
    expect(summariseBackup(createBackup(workspace(), AT))).toContain('1 customer');
    expect(summariseBackup({ ...createBackup(workspace(), AT), counts: {} })).toBe('');
  });
});

describe('reading a backup', () => {
  it('round-trips the workspace exactly, ids and relationships included', () => {
    const state = workspace();
    const result = readBackup(backupJson(createBackup(state, AT)));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.warnings).toEqual([]);
    expect(result.backup.state).toEqual(JSON.parse(JSON.stringify(state)));
    expect(result.backup.state.measurements[0].evidenceId).toBe('e1');
    expect(result.backup.state.planes[0].jobId).toBe('j1');
  });

  it('refuses a file that is not JSON', () => {
    const result = readBackup('{not json');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.join(' ')).toMatch(/not JSON/i);
  });

  it('refuses a JSON file that is not a backup', () => {
    const result = readBackup(JSON.stringify({ hello: 'world' }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.join(' ')).toMatch(/not a Sheet Set Pro backup/i);
  });

  it('refuses a backup written by a newer application', () => {
    const backup = createBackup(workspace(), AT);
    const result = readBackup(JSON.stringify({ ...backup, version: BACKUP_VERSION + 1 }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.join(' ')).toMatch(/newer version/i);
  });

  it('refuses a backup with no usable version', () => {
    const backup = createBackup(workspace(), AT);
    const { version: _dropped, ...withoutVersion } = backup;
    const result = readBackup(JSON.stringify(withoutVersion));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.join(' ')).toMatch(/version/i);
  });

  it('refuses a corrupted backup: an edited record no longer matches the checksum', () => {
    const backup = createBackup(workspace(), AT);
    const edited = JSON.parse(backupJson(backup)) as typeof backup;
    edited.state.jobs[0].title = 'Edited after the backup was written';
    const result = readBackup(JSON.stringify(edited));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.join(' ')).toMatch(/checksum/i);
  });

  it('refuses a backup whose declared count does not match the records it holds', () => {
    const backup = createBackup(workspace(), AT);
    const tampered = { ...backup, counts: { ...backup.counts, jobs: 99 } };
    const result = readBackup(JSON.stringify(tampered));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.join(' ')).toMatch(/counts.jobs is 99 but the backup holds 1/);
  });

  it('refuses a backup with a record that points at nothing', () => {
    const state = workspace();
    const broken: AppState = { ...state, planes: [{ ...state.planes[0], jobId: 'j-missing' }] };
    const backup = createBackup(broken, AT);
    const result = readBackup(backupJson(backup));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.join(' ')).toMatch(/planes\[0\] P1.*j-missing/);
  });

  it('refuses a backup that is missing a collection', () => {
    const backup = createBackup(workspace(), AT);
    const { invoices: _dropped, ...stateWithoutInvoices } = backup.state as unknown as Record<string, unknown>;
    const result = readBackup(JSON.stringify({ ...backup, state: stateWithoutInvoices }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.join(' ')).toMatch(/invoices/);
  });

  it('refuses duplicate ids rather than restoring one record twice', () => {
    const state = workspace();
    const duplicated: AppState = { ...state, customers: [state.customers[0], { ...state.customers[0] }] };
    const result = readBackup(backupJson(createBackup(duplicated, AT)));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.join(' ')).toMatch(/customers.*c1.*more than once/i);
  });

  it('refuses an older backup that carries supplier orders, naming them', () => {
    const backup = createBackup(workspace(), AT);
    const withSupplier = {
      ...backup,
      state: { ...backup.state, supplierExports: [{ id: 'x1', jobId: 'j1', number: 'SO-0001' }] },
    };
    const result = readBackup(JSON.stringify(withSupplier));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.join(' ')).toMatch(/supplierExports/);
    expect(result.problems.join(' ')).toMatch(/nothing was restored|not stored/i);
  });
});

describe('referential integrity', () => {
  it('accepts the commercial chain: quote, invoice, payment and allocation on one job', () => {
    expect(problemsOf(commercial())).toEqual([]);
  });

  it('accepts an invoice with no quote and no supersession', () => {
    const state = commercial();
    expect(problemsOf({ ...state, invoices: [{ ...INVOICE, quoteId: null, supersededByInvoiceId: null }] })).toEqual([]);
  });

  it('rejects an invoice naming a quote that is not in the backup', () => {
    const state = commercial();
    const problems = problemsOf({ ...state, invoices: [{ ...INVOICE, quoteId: 'q-missing' }] });
    expect(problems.join(' ')).toMatch(/invoices\[0\] INV-0001 names quote q-missing, which is not in the backup/);
  });

  it('rejects an invoice naming a quote from another job', () => {
    const state = commercial();
    const otherQuote = { ...QUOTE, id: 'q2', jobId: 'j2', number: 'Q-0002' };
    const problems = problemsOf({
      ...state,
      jobs: [...state.jobs, { ...state.jobs[0], id: 'j2', jobNumber: 'J-0002' }],
      quotes: [QUOTE, otherQuote],
      invoices: [{ ...INVOICE, quoteId: 'q2' }],
    });
    expect(problems.join(' ')).toMatch(/invoices\[0\] INV-0001 names quote q2, which belongs to another job/);
  });

  it('rejects an invoice naming a superseding invoice that is not in the backup', () => {
    const state = commercial();
    const problems = problemsOf({ ...state, invoices: [{ ...INVOICE, supersededByInvoiceId: 'i-missing' }] });
    expect(problems.join(' ')).toMatch(/invoices\[0\] INV-0001 is superseded by i-missing, which is not in the backup/);
  });

  it('rejects an invoice naming a superseding invoice from another job', () => {
    const state = commercial();
    const replacement = { ...INVOICE, id: 'i2', jobId: 'j2', number: 'INV-0002', status: 'draft' as const };
    const problems = problemsOf({
      ...state,
      jobs: [...state.jobs, { ...state.jobs[0], id: 'j2', jobNumber: 'J-0002' }],
      invoices: [{ ...INVOICE, supersededByInvoiceId: 'i2' }, replacement],
    });
    expect(problems.join(' ')).toMatch(/invoices\[0\] INV-0001 is superseded by i2, which belongs to another job/);
  });

  it('rejects an invoice that supersedes itself', () => {
    const state = commercial();
    const problems = problemsOf({ ...state, invoices: [{ ...INVOICE, supersededByInvoiceId: 'i1' }] });
    expect(problems.join(' ')).toMatch(/invoices\[0\] INV-0001 names itself as the invoice that superseded it/);
  });

  it('rejects a measurement whose evidence belongs to another job', () => {
    const state = workspace();
    const problems = problemsOf({
      ...state,
      jobs: [...state.jobs, { ...state.jobs[0], id: 'j2', jobNumber: 'J-0002' }],
      evidence: [{ ...state.evidence[0], jobId: 'j2' }],
    });
    expect(problems.join(' ')).toMatch(
      /measurements\[0\] belongs to job j1 but cites evidence e1, which belongs to job j2/,
    );
  });

  it('rejects a measurement whose job has no such record', () => {
    const state = workspace();
    const problems = problemsOf({ ...state, measurements: [{ ...state.measurements[0], jobId: 'j-missing' }] });
    expect(problems.join(' ')).toMatch(/measurements\[0\] belongs to job j-missing, which is not in the backup/);
  });

  it('rejects a job naming a catalogue profile that is not in the backup', () => {
    const state = workspace();
    const problems = problemsOf({ ...state, jobs: [{ ...state.jobs[0], profileId: 'profile-missing' }] });
    expect(problems.join(' ')).toMatch(/jobs\[0\] J-0001 names catalogue profile profile-missing/);
  });

  it('rejects an allocation naming a payment that is not in the backup', () => {
    const state = commercial();
    const problems = problemsOf({ ...state, allocations: [{ ...ALLOCATION, paymentId: 'pay-missing' }] });
    expect(problems.join(' ')).toMatch(/allocations\[0\] cites payment pay-missing, which is not in the backup/);
  });

  it('rejects an allocation naming an invoice that is not in the backup', () => {
    const state = commercial();
    const problems = problemsOf({ ...state, allocations: [{ ...ALLOCATION, invoiceId: 'i-missing' }] });
    expect(problems.join(' ')).toMatch(/allocations\[0\] cites invoice i-missing, which is not in the backup/);
  });

  it('rejects an allocation whose payment and invoice belong to different jobs', () => {
    const state = commercial();
    const problems = problemsOf({
      ...state,
      jobs: [...state.jobs, { ...state.jobs[0], id: 'j2', jobNumber: 'J-0002' }],
      invoices: [{ ...INVOICE, jobId: 'j2' }],
    });
    expect(problems.join(' ')).toMatch(
      /allocations\[0\] pays invoice i1 on job j2 from payment pay1 on job j1: an allocation cannot cross jobs/,
    );
  });

  it('rejects two payments that share an idempotency key', () => {
    const state = commercial();
    const problems = problemsOf({ ...state, payments: [PAYMENT, { ...PAYMENT, id: 'pay2' }] });
    expect(problems.join(' ')).toMatch(/payments pay1 and pay2 share idempotency key key-1/);
  });

  it('accepts an activity event whose subject has since been deleted', () => {
    const state = workspace();
    expect(
      problemsOf({
        ...state,
        activity: [{ ...state.activity[0], subjectType: 'customer', subjectId: 'deleted-customer' }],
      }),
    ).toEqual([]);
  });
});

describe('declared counts', () => {
  const withCounts = (counts: unknown) => {
    const backup = createBackup(commercial(), AT);
    return readBackup(JSON.stringify({ ...backup, counts }));
  };

  it('accepts counts that describe the records exactly', () => {
    const backup = createBackup(commercial(), AT);
    const result = readBackup(backupJson(backup));
    expect(result.ok).toBe(true);
  });

  it('refuses a counts object missing a collection', () => {
    const backup = createBackup(commercial(), AT);
    const { jobs: _dropped, ...rest } = backup.counts;
    const result = withCounts(rest);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.join(' ')).toMatch(/counts has no jobs entry/);
  });

  it('refuses a counts object with an unexpected collection', () => {
    const result = withCounts({ ...createBackup(commercial(), AT).counts, ghosts: 0 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.join(' ')).toMatch(/counts names ghosts, which is not a collection/);
  });

  it('refuses a negative count', () => {
    const result = withCounts({ ...createBackup(commercial(), AT).counts, jobs: -1 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.join(' ')).toMatch(/counts.jobs is -1, which is not a whole number of records/);
  });

  it('refuses a fractional count', () => {
    const result = withCounts({ ...createBackup(commercial(), AT).counts, jobs: 1.5 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.join(' ')).toMatch(/counts.jobs is 1.5/);
  });

  it('refuses a count written as a string', () => {
    const result = withCounts({ ...createBackup(commercial(), AT).counts, jobs: '1' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.join(' ')).toMatch(/counts.jobs is "1"/);
  });

  it('refuses a null count', () => {
    const result = withCounts({ ...createBackup(commercial(), AT).counts, jobs: null });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.join(' ')).toMatch(/counts.jobs is null/);
  });

  it('refuses a count that disagrees with the records', () => {
    const result = withCounts({ ...createBackup(commercial(), AT).counts, jobs: 2 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.join(' ')).toMatch(/counts.jobs is 2 but the backup holds 1/);
  });

  it('refuses a workspace version this build would discard on the next load', () => {
    const backup = createBackup(commercial(), AT);
    const result = readBackup(JSON.stringify({ ...backup, state: { ...backup.state, version: 2 } }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.join(' ')).toMatch(/workspace this build cannot keep/);
  });

  it('refuses a backup with no counts at all', () => {
    const backup = createBackup(commercial(), AT);
    const { counts: _dropped, ...withoutCounts } = backup;
    const result = readBackup(JSON.stringify(withoutCounts));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.join(' ')).toMatch(/no counts/);
  });
});

describe('restoring a backup', () => {
  it('replaces a local workspace with the backup, keeping the business identity', () => {
    const current: AppState = { ...createInitialState(), company: { ...createInitialState().company, id: 'b1' } };
    const backup = createBackup(workspace(), AT);
    const prepared = prepareRestore(current, backup, 'local');
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.state.jobs).toHaveLength(1);
    expect(prepared.state.company.id).toBe('b1');
    expect(prepared.state.company.displayName).toBe('Mitchell’s Metal Roofing');
  });

  it('refuses to restore over a shared workspace that already holds records', () => {
    const current = workspace();
    const backup = createBackup(workspace(), AT);
    expect(restoreBlocker(current, 'remote')).toMatch(/already holds records/);
    const prepared = prepareRestore(current, backup, 'remote');
    expect(prepared.ok).toBe(false);
    if (prepared.ok) return;
    expect(prepared.message).toMatch(/already holds records/);
  });

  it('allows a restore into an empty shared workspace', () => {
    // The state a shared workspace starts in: no records and no activity yet.
    const empty: AppState = { ...createInitialState(), catalogue: [], activity: [] };
    expect(restoreBlocker(empty, 'remote')).toBeNull();
    const prepared = prepareRestore(empty, createBackup(workspace(), AT), 'remote');
    expect(prepared.ok).toBe(true);
  });

  it('allows a restore over catalogue profiles, which are configuration', () => {
    const empty: AppState = { ...createInitialState(), activity: [] };
    expect(empty.catalogue.length).toBeGreaterThan(0);
    expect(restoreBlocker(empty, 'remote')).toBeNull();
  });

  it('refuses a shared-workspace restore once the activity log holds an event', () => {
    // The database refuses every activity delete, so a restore that replaced the log would
    // fail there. Changing one setting is enough to create such an event.
    const empty: AppState = { ...createInitialState(), catalogue: [], activity: [{ ...createInitialState().activity[0] }] };
    const blocker = restoreBlocker(empty, 'remote');
    expect(blocker).toMatch(/activity/);
    const prepared = prepareRestore(empty, createBackup(workspace(), AT), 'remote');
    expect(prepared.ok).toBe(false);
  });

  it('never asks a shared workspace to delete an activity event', () => {
    // What the database would be asked to do, for the only restore it permits.
    const empty: AppState = { ...createInitialState(), catalogue: [], activity: [] };
    const prepared = prepareRestore(empty, createBackup(workspace(), AT), 'remote');
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    const activityChange = diffState(empty, prepared.state, 'b1').find(
      (change) => change.collection === 'activity',
    );
    expect(activityChange?.deletes ?? []).toEqual([]);
  });

  it('keeps the newest 500 activity events, as the application does everywhere', () => {
    // Newest first, as the workspace holds its log: event-0 is the newest.
    const full = Array.from({ length: 500 }, (_, index) => ({
      ...createInitialState().activity[0],
      id: `event-${index}`,
      at: new Date(Date.UTC(2026, 0, 1, 0, 499 - index)).toISOString(),
      detail: `Event ${index}.`,
    }));
    const source: AppState = { ...workspace(), activity: full };
    const empty: AppState = { ...createInitialState(), catalogue: [], activity: [] };
    const prepared = prepareRestore(empty, createBackup(source, AT), 'local');
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.state.activity).toHaveLength(500);
    expect(prepared.state.activity[0].type).toBe('workspace.restored');
    expect(prepared.state.activity.some((event) => event.id === 'event-0')).toBe(true);
    expect(prepared.state.activity.some((event) => event.id === 'event-499')).toBe(false);
  });

  it('changes nothing when the restore is refused', () => {
    const current = workspace();
    const prepared = prepareRestore(current, createBackup(workspace(), AT), 'remote');
    expect(prepared.ok).toBe(false);
    expect(current.jobs).toHaveLength(1);
    expect(current).toEqual(workspace());
  });

  it('records the restore in the activity log of the restored workspace', () => {
    const empty: AppState = { ...createInitialState(), company: { ...createInitialState().company, id: 'b1' } };
    const prepared = prepareRestore(empty, createBackup(workspace(), AT), 'local');
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.state.activity[0].type).toBe('workspace.restored');
  });
});

describe('an approval that names its revision and calculation', () => {
  const approvedJob = (over: Partial<AppState['jobs'][number]> = {}) => ({
    ...workspace().jobs[0],
    operatorApproved: true,
    operatorApprovedAt: AT,
    operatorApprovedFingerprint: '0123456789abcdef',
    operatorApprovedRevisionId: 'r1',
    operatorApprovedSnapshotId: 's1',
    ...over,
  });

  const revision = {
    id: 'r1',
    jobId: 'j1',
    revision: 1,
    state: 'ACCEPTED' as const,
    outline: [],
    planes: [],
    features: [],
    metrics: { outlineAreaMm2: 0, planAreaMm2: 0, slopeAreaMm2: 0, perimeterMm: 0, planeCount: 0 },
    readiness: { state: 'READY' as const, blocking: [], warnings: [] },
    provenance: {
      kind: 'manual' as const,
      imageRef: null,
      imageWidthPx: null,
      imageHeightPx: null,
      groundSampleMmPerPx: null,
      crsEpsg: null,
      georeferencing: 'none' as const,
      controlPointResidualRm: null,
      aiModels: [],
      capturedAt: null,
      imagery: null,
      method: 'Test.',
    },
    aiProposal: null,
    operatorEdits: 0,
    fingerprint: 'revision-1',
    createdAt: AT,
    acceptedAt: AT,
    supersededById: null,
  };

  const withRevision = (over: Partial<AppState['jobs'][number]> = {}) => {
    const state = workspace();
    return {
      ...state,
      jobs: [approvedJob(over)],
      geometryRevisions: [revision],
      snapshots: state.snapshots.map((snapshot) => ({ ...snapshot, geometryRevisionId: 'r1' })),
    };
  };

  it('accepts an approval whose revision and calculation are in the backup', () => {
    expect(problemsOf(withRevision())).toEqual([]);
  });

  it('rejects an approval naming a revision that is not in the backup', () => {
    const state = withRevision();
    expect(problemsOf({ ...state, geometryRevisions: [] }).join(' ')).toMatch(
      /is approved against revision r1, which is not in the backup/,
    );
  });

  it('rejects an approval naming a calculation that is not in the backup', () => {
    const state = withRevision();
    expect(problemsOf({ ...state, snapshots: [] }).join(' ')).toMatch(
      /is approved against calculation s1, which is not in the backup/,
    );
  });

  it('rejects an approval naming a revision that belongs to another job', () => {
    const state = withRevision();
    const otherJobRevision = { ...revision, id: 'r2', jobId: 'j2' };
    const problems = problemsOf({
      ...state,
      geometryRevisions: [otherJobRevision],
      jobs: [{ ...approvedJob({ operatorApprovedRevisionId: 'r2' }) }, { ...state.jobs[0], id: 'j2', jobNumber: 'J-0002' }],
    });
    expect(problems.join(' ')).toMatch(/is approved against revision r2, which belongs to another job/);
  });
});
