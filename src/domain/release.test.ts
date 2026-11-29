import { describe, expect, it } from 'vitest';
import type { CalcSnapshot, Plane } from '@/data/types';
import { geometryApprovalFingerprint } from './approval';
import {
  authoritativeSnapshot,
  bindApproval,
  checkRelease,
  clearApproval,
  newestSnapshotForRevision,
  releaseInputsFor,
  type Approval,
  type ReleaseInputs,
} from './release';

const JOB = 'job-1';
const FP = 'a1b2c3d4e5f60718';

let clock = 0;
function snapshot(overrides: Partial<CalcSnapshot> = {}): CalcSnapshot {
  clock += 1;
  return {
    id: `snap-${clock}`,
    jobId: JOB,
    createdAt: new Date(Date.UTC(2026, 10, 29, 0, 0, clock)).toISOString(),
    inputFingerprint: `in-${clock}`,
    outputFingerprint: `out-${clock}`,
    engineVersion: '1.0.0',
    totalSheets: 12,
    totalSheetLengthMm: 48_000,
    areaMm2: 96_000_000,
    blockingIssues: 0,
    executedIn: 'client',
    isAuthoritative: false,
    geometryRevisionId: 'rev-1',
    ...overrides,
  };
}

function plane(overrides: Partial<Plane> = {}): Plane {
  return {
    id: 'plane-1',
    jobId: JOB,
    ref: 'P1',
    xMm: 0,
    yMm: 0,
    widthMm: 10_000,
    lengthMm: 4_000,
    pitchMicrodeg: 20_000_000,
    fall: 'south',
    ridgeWidthMm: null,
    ...overrides,
  } as Plane;
}

function approved(revisionId: string, snapshotId: string, fingerprint: string | null = FP): Approval {
  return { fingerprint, revisionId, snapshotId, approvedAt: '2026-11-29T01:00:00.000Z' };
}

function inputs(overrides: Partial<ReleaseInputs> = {}): ReleaseInputs {
  const current = snapshot();
  return {
    jobId: JOB,
    acceptedRevisionId: 'rev-1',
    acceptedRevisionNumber: 1,
    currentFingerprint: FP,
    approval: approved('rev-1', current.id),
    snapshots: [current],
    ...overrides,
  };
}

describe('manufacturing release follows the current geometry', () => {
  it('releases the newest complete calculation for the accepted revision', () => {
    const decision = checkRelease(inputs());
    expect(decision.ok).toBe(true);
    expect(decision.blockers).toEqual([]);
    expect(decision.snapshot).not.toBeNull();
  });

  it('blocks release when the roof geometry changed after the calculation', () => {
    const old = snapshot({ geometryRevisionId: 'rev-1' });
    const decision = checkRelease(
      inputs({ acceptedRevisionId: 'rev-2', acceptedRevisionNumber: 2, approval: approved('rev-2', old.id), snapshots: [old] }),
    );
    expect(decision.ok).toBe(false);
    expect(decision.blockers.join(' ')).toMatch(/No layout calculation exists for roof revision 2/);
  });

  it('releases again once a calculation is made against the new geometry', () => {
    const old = snapshot({ geometryRevisionId: 'rev-1' });
    const fresh = snapshot({ geometryRevisionId: 'rev-2' });
    const decision = checkRelease(
      inputs({
        acceptedRevisionId: 'rev-2',
        acceptedRevisionNumber: 2,
        approval: approved('rev-2', fresh.id),
        snapshots: [fresh, old],
      }),
    );
    expect(decision.ok).toBe(true);
    expect(decision.snapshot?.geometryRevisionId).toBe('rev-2');
  });

  it('refuses a calculation the operator picked from an older revision', () => {
    const old = snapshot({ geometryRevisionId: 'rev-1' });
    const fresh = snapshot({ geometryRevisionId: 'rev-2' });
    const decision = checkRelease(
      inputs({
        acceptedRevisionId: 'rev-2',
        acceptedRevisionNumber: 2,
        approval: approved('rev-2', fresh.id),
        snapshots: [fresh, old],
        selectedSnapshotId: old.id,
      }),
    );
    expect(decision.ok).toBe(false);
    expect(decision.blockers.join(' ')).toMatch(/made from a different roof revision/);
  });

  it('refuses a calculation superseded by a newer one for the same geometry', () => {
    const first = snapshot({ geometryRevisionId: 'rev-1' });
    const second = snapshot({ geometryRevisionId: 'rev-1' });
    const decision = checkRelease(
      inputs({ approval: approved('rev-1', second.id), snapshots: [second, first], selectedSnapshotId: first.id }),
    );
    expect(decision.ok).toBe(false);
    expect(decision.blockers.join(' ')).toMatch(/superseded by a newer calculation/);
  });

  it('refuses an incomplete calculation', () => {
    const broken = snapshot({ blockingIssues: 2 });
    const decision = checkRelease(inputs({ approval: approved('rev-1', broken.id), snapshots: [broken] }));
    expect(decision.ok).toBe(false);
    expect(decision.blockers.join(' ')).toMatch(/incomplete \(2 blocking issues\)/);
  });

  it('does not let an older complete calculation stand in for a newer incomplete one', () => {
    const complete = snapshot({ geometryRevisionId: 'rev-1' });
    const incomplete = snapshot({ geometryRevisionId: 'rev-1', blockingIssues: 3 });
    const decision = checkRelease(
      inputs({ approval: approved('rev-1', complete.id), snapshots: [incomplete, complete] }),
    );
    expect(decision.ok).toBe(false);
    expect(decision.snapshot).toBeNull();
    expect(decision.blockers.join(' ')).toMatch(/newest calculation for roof revision 1 is incomplete \(3 blocking issues\)/);
    expect(newestSnapshotForRevision([incomplete, complete], JOB, 'rev-1')?.id).toBe(incomplete.id);
  });

  it('refuses when no calculation exists at all', () => {
    const decision = checkRelease(inputs({ approval: null, snapshots: [] }));
    expect(decision.ok).toBe(false);
    expect(decision.blockers.join(' ')).toMatch(/No layout calculation exists for this job/);
  });

  it('refuses when no geometry has been accepted', () => {
    const decision = checkRelease(inputs({ acceptedRevisionId: null, acceptedRevisionNumber: null }));
    expect(decision.ok).toBe(false);
    expect(decision.blockers.join(' ')).toMatch(/No accepted roof geometry revision/);
  });

  it('refuses an approval that belongs to an older geometry revision', () => {
    const current = snapshot();
    const decision = checkRelease(inputs({ approval: approved('rev-0', current.id), snapshots: [current] }));
    expect(decision.ok).toBe(false);
    expect(decision.blockers.join(' ')).toMatch(/approval refers to a different roof revision/);
  });

  it('refuses an approval given before the geometry was recalculated', () => {
    const approvedCalc = snapshot();
    const recalculated = snapshot();
    const decision = checkRelease(
      inputs({ approval: approved('rev-1', approvedCalc.id), snapshots: [recalculated, approvedCalc] }),
    );
    expect(decision.ok).toBe(false);
    expect(decision.blockers.join(' ')).toMatch(/newer calculation has replaced the one that was approved/);
  });

  it('refuses an approval that is not tied to any revision', () => {
    const current = snapshot();
    const decision = checkRelease(inputs({ approval: approved(null as never, null as never), snapshots: [current] }));
    expect(decision.ok).toBe(false);
    expect(decision.blockers.join(' ')).toMatch(/not tied to a roof revision/);
  });

  it('refuses an approval given for geometry that has since been edited', () => {
    const current = snapshot();
    const decision = checkRelease(
      inputs({ approval: approved('rev-1', current.id, 'ffffffffffffffff'), snapshots: [current] }),
    );
    expect(decision.ok).toBe(false);
    expect(decision.blockers.join(' ')).toMatch(/roof geometry has changed since it was approved/);
  });

  it('refuses an approval that carries no geometry fingerprint', () => {
    const current = snapshot();
    const decision = checkRelease(inputs({ approval: approved('rev-1', current.id, null), snapshots: [current] }));
    expect(decision.ok).toBe(false);
    expect(decision.blockers.join(' ')).toMatch(/roof geometry has changed since it was approved/);
  });

  it('ignores a newer snapshot that was calculated from different geometry', () => {
    const current = snapshot({ geometryRevisionId: 'rev-1' });
    const elsewhere = snapshot({ geometryRevisionId: 'rev-9' });
    const decision = checkRelease(inputs({ approval: approved('rev-1', current.id), snapshots: [elsewhere, current] }));
    expect(decision.ok).toBe(true);
    expect(decision.snapshot?.id).toBe(current.id);
  });

  it('does not let a stale calculation become authoritative by changing its status', () => {
    const stale = snapshot({ geometryRevisionId: 'rev-1', isAuthoritative: true, blockingIssues: 0 });
    expect(authoritativeSnapshot([stale], JOB, 'rev-2')).toBeNull();
    const decision = checkRelease(
      inputs({ acceptedRevisionId: 'rev-2', acceptedRevisionNumber: 2, approval: approved('rev-2', stale.id), snapshots: [stale] }),
    );
    expect(decision.ok).toBe(false);
  });

  it('never treats another job’s calculation as this job’s', () => {
    const other = snapshot({ jobId: 'job-2' });
    const decision = checkRelease(inputs({ approval: null, snapshots: [other] }));
    expect(decision.ok).toBe(false);
    expect(decision.blockers.join(' ')).toMatch(/No layout calculation exists for this job/);
  });
});

describe('approval names what was actually reviewed', () => {
  const revision = (id: string, number: number) => ({ id, jobId: JOB, revision: number, state: 'ACCEPTED' }) as never;

  function job(overrides: Record<string, unknown> = {}) {
    return {
      id: JOB,
      operatorApproved: false,
      operatorApprovedFingerprint: null,
      operatorApprovedRevisionId: null,
      operatorApprovedSnapshotId: null,
      operatorApprovedAt: null,
      updatedAt: '2026-11-29T00:00:00.000Z',
      ...overrides,
    } as never;
  }

  it('binds an approval to the geometry, the accepted revision and its newest calculation', () => {
    const current = snapshot();
    const planes = [plane()];
    const bound = bindApproval(
      job(),
      { planes, geometryRevisions: [revision('rev-1', 1)], snapshots: [current] },
      '2026-11-29T02:00:00.000Z',
    );
    expect(bound.operatorApproved).toBe(true);
    expect(bound.operatorApprovedFingerprint).toBe(geometryApprovalFingerprint(planes));
    expect(bound.operatorApprovedRevisionId).toBe('rev-1');
    expect(bound.operatorApprovedSnapshotId).toBe(current.id);
  });

  it('ignores ids a caller tries to smuggle in', () => {
    const current = snapshot();
    const bound = bindApproval(
      job({ operatorApprovedRevisionId: 'rev-fake', operatorApprovedSnapshotId: 'snap-fake' }),
      { planes: [plane()], geometryRevisions: [revision('rev-1', 1)], snapshots: [current] },
      '2026-11-29T02:00:00.000Z',
    );
    expect(bound.operatorApprovedRevisionId).toBe('rev-1');
    expect(bound.operatorApprovedSnapshotId).toBe(current.id);
  });

  it('binds nothing but the geometry when no revision has been accepted', () => {
    const bound = bindApproval(
      job(),
      { planes: [plane()], geometryRevisions: [], snapshots: [snapshot()] },
      '2026-11-29T02:00:00.000Z',
    );
    expect(bound.operatorApprovedRevisionId).toBeNull();
    expect(bound.operatorApprovedSnapshotId).toBeNull();
  });

  it('withdraws an approval completely', () => {
    const cleared = clearApproval(
      job({
        operatorApproved: true,
        operatorApprovedFingerprint: FP,
        operatorApprovedRevisionId: 'rev-1',
        operatorApprovedSnapshotId: 'snap-1',
      }),
      '2026-11-29T03:00:00.000Z',
    );
    expect(cleared.operatorApproved).toBe(false);
    expect(cleared.operatorApprovedFingerprint).toBeNull();
    expect(cleared.operatorApprovedRevisionId).toBeNull();
    expect(cleared.operatorApprovedSnapshotId).toBeNull();
    expect(cleared.operatorApprovedAt).toBeNull();
  });

  it('reads no approval at all from a job whose flag is off', () => {
    const current = snapshot();
    const inputsRead = releaseInputsFor(
      {
        jobs: [job({ operatorApprovedRevisionId: 'rev-1', operatorApprovedSnapshotId: current.id })] as never,
        planes: [plane()] as never,
        geometryRevisions: [revision('rev-1', 1)],
        snapshots: [current],
      },
      JOB,
    );
    expect(inputsRead.approval).toBeNull();
    expect(inputsRead.acceptedRevisionNumber).toBe(1);
    expect(inputsRead.currentFingerprint).toBe(geometryApprovalFingerprint([plane()]));
  });
});

describe('geometry that moves under a release', () => {
  it('a decision taken before the change is not the decision that matters', () => {
    const before = snapshot({ geometryRevisionId: 'rev-1' });
    const planes = [plane()];
    const state = {
      jobs: [
        {
          id: JOB,
          operatorApproved: true,
          operatorApprovedFingerprint: geometryApprovalFingerprint(planes),
          operatorApprovedRevisionId: 'rev-1',
          operatorApprovedSnapshotId: before.id,
        },
      ] as never,
      planes: planes as never,
      geometryRevisions: [{ id: 'rev-1', jobId: JOB, revision: 1, state: 'ACCEPTED' }] as never,
      snapshots: [before],
    };
    expect(checkRelease(releaseInputsFor(state, JOB)).ok).toBe(true);

    // The roof is edited while the export is in flight: same revision pointer, new shape.
    const edited = { ...state, planes: [plane({ widthMm: 11_000 })] as never };
    const decision = checkRelease(releaseInputsFor(edited, JOB));
    expect(decision.ok).toBe(false);
    expect(decision.blockers.join(' ')).toMatch(/roof geometry has changed since it was approved/);
  });

  it('a newly accepted revision is refused until it is calculated and approved', () => {
    const before = snapshot({ geometryRevisionId: 'rev-1' });
    const planes = [plane()];
    const after = {
      jobs: [
        {
          id: JOB,
          operatorApproved: false,
          operatorApprovedFingerprint: null,
          operatorApprovedRevisionId: null,
          operatorApprovedSnapshotId: null,
        },
      ] as never,
      planes: planes as never,
      geometryRevisions: [{ id: 'rev-2', jobId: JOB, revision: 2, state: 'ACCEPTED' }] as never,
      snapshots: [before],
    };
    const decision = checkRelease(releaseInputsFor(after, JOB));
    expect(decision.ok).toBe(false);
    expect(decision.blockers.join(' ')).toMatch(/No layout calculation exists for roof revision 2/);
  });
});
