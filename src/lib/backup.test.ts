import { describe, expect, it } from 'vitest';
import { createInitialState } from '@/data/seed';
import { COLLECTION_ORDER } from '@/data/persistence';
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
    expect(result.problems.join(' ')).toMatch(/jobs: the file claims 99 record\(s\) but contains 1/);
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
    const empty: AppState = { ...createInitialState(), company: { ...createInitialState().company, id: 'b1' } };
    expect(restoreBlocker(empty, 'remote')).toBeNull();
    const prepared = prepareRestore(empty, createBackup(workspace(), AT), 'remote');
    expect(prepared.ok).toBe(true);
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
