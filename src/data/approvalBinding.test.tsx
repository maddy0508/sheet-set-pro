// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { AppStoreProvider, useStore } from '@/data/store';
import { divideOutline } from '@/domain/roofPlanes';
import { degToMicro } from '@/domain/units';
import type { OutlinePoint } from '@/domain/outline';
import type { GeometryProvenance } from '@/data/types';

/**
 * An approval covers one roof revision and one calculation.
 *
 * The store is the only writer, so it is where the binding is kept true: an approval cannot be
 * recorded without both, a different revision or different numbers withdraws it rather than
 * letting an old approval release a new roof, and an identical recalculation keeps it.
 */

const wrapper = ({ children }: { children: ReactNode }) => <AppStoreProvider>{children}</AppStoreProvider>;

const PITCH = degToMicro(22.5);

const RECT: OutlinePoint[] = [
  { xMm: 0, yMm: 0 },
  { xMm: 8000, yMm: 0 },
  { xMm: 8000, yMm: 4000 },
  { xMm: 0, yMm: 4000 },
];

const LONGER: OutlinePoint[] = [
  { xMm: 0, yMm: 0 },
  { xMm: 12000, yMm: 0 },
  { xMm: 12000, yMm: 4000 },
  { xMm: 0, yMm: 4000 },
];

const PROVENANCE: GeometryProvenance = {
  kind: 'manual',
  imageRef: null,
  imageWidthPx: null,
  imageHeightPx: null,
  groundSampleMmPerPx: null,
  crsEpsg: null,
  georeferencing: 'none',
  controlPointResidualRm: null,
  aiModels: [],
  capturedAt: null,
  imagery: null,
  method: 'Synthetic test roof, entered by hand.',
};

function setup() {
  const { result } = renderHook(() => useStore(), { wrapper });
  const actions = () => result.current.actions;
  const run = <T,>(work: () => T): T => {
    let outcome!: T;
    act(() => {
      outcome = work();
    });
    return outcome;
  };

  let jobId = '';
  run(() => {
    const customer = actions().saveCustomer({ name: 'Binding Customer', email: 'binding@example.test' });
    jobId = actions().saveJob({ customerId: customer.id, title: 'Binding roof' }).id;
    for (const plane of [
      { ref: 'P1', xMm: 0, yMm: 0, widthMm: 8000, lengthMm: 2164, pitchMicrodeg: PITCH, fall: 'north' as const },
      { ref: 'P2', xMm: 0, yMm: 2000, widthMm: 8000, lengthMm: 2164, pitchMicrodeg: PITCH, fall: 'south' as const },
    ]) {
      actions().addPlane(jobId, plane);
    }
  });

  const accept = (outline: OutlinePoint[]) =>
    run(() => {
      const saved = actions().saveGeometryRevision(jobId, {
        outline,
        planes: divideOutline(outline, 'gable', { pitchMicrodeg: PITCH, fall: 'south' }),
        provenance: PROVENANCE,
        aiProposal: null,
        operatorEdits: 0,
      });
      expect(saved.ok).toBe(true);
      expect(actions().acceptGeometryRevision(saved.revision!.id).ok).toBe(true);
      return saved.revision!;
    });

  const calculate = (outputFingerprint: string) =>
    run(() =>
      actions().recordSnapshot({
        jobId,
        inputFingerprint: 'aaaaaaaaaaaaaaaa',
        outputFingerprint,
        engineVersion: 'binding-test/1',
        totalSheets: 10,
        totalSheetLengthMm: 20_000,
        areaMm2: 10_000_000,
        blockingIssues: 0,
        executedIn: 'client',
        isAuthoritative: false,
      }),
    );

  const job = () => result.current.state.jobs.find((item) => item.id === jobId)!;
  const newestSnapshot = () => result.current.state.snapshots.find((item) => item.jobId === jobId)!;

  return { result, actions, run, accept, calculate, job, newestSnapshot, jobId: () => jobId };
}

describe('an approval is bound to a revision and a calculation', () => {
  it('cannot be recorded until a revision is accepted', () => {
    const { actions, run, jobId } = setup();
    const outcome = run(() => actions().approveGeometry(jobId()));
    expect(outcome.ok).toBe(false);
    expect(outcome.message).toMatch(/accept a roof geometry revision/i);
  });

  it('cannot be recorded until a calculation exists for the accepted revision', () => {
    const { actions, run, job, accept } = setup();
    accept(RECT);
    const outcome = run(() => actions().approveGeometry(job().id));
    expect(outcome.ok).toBe(false);
    expect(outcome.message).toMatch(/record a calculation/i);
  });

  it('records the accepted revision and the calculation it covers', () => {
    const { accept, calculate, actions, run, job, newestSnapshot } = setup();
    const revision = accept(RECT);
    calculate('1111111111111111');
    expect(run(() => actions().approveGeometry(job().id))).toEqual({ ok: true });
    expect(job().operatorApproved).toBe(true);
    expect(job().operatorApprovedRevisionId).toBe(revision.id);
    expect(job().operatorApprovedSnapshotId).toBe(newestSnapshot().id);
  });

  it('withdraws the approval when the roof is recalculated to different numbers', () => {
    const { accept, calculate, actions, run, job } = setup();
    accept(RECT);
    calculate('1111111111111111');
    run(() => actions().approveGeometry(job().id));
    expect(job().operatorApproved).toBe(true);

    calculate('2222222222222222');
    expect(job().operatorApproved).toBe(false);
    expect(job().operatorApprovedRevisionId).toBeNull();
    expect(job().operatorApprovedSnapshotId).toBeNull();
  });

  it('keeps the approval when an identical calculation is recorded again', () => {
    const { accept, calculate, actions, run, job, newestSnapshot } = setup();
    accept(RECT);
    calculate('1111111111111111');
    run(() => actions().approveGeometry(job().id));
    const approvedSnapshot = job().operatorApprovedSnapshotId;

    calculate('1111111111111111');
    expect(job().operatorApproved).toBe(true);
    expect(job().operatorApprovedSnapshotId).not.toBe(approvedSnapshot);
    expect(job().operatorApprovedSnapshotId).toBe(newestSnapshot().id);
  });

  it('withdraws the approval when a different revision becomes the accepted roof', () => {
    const { accept, calculate, actions, run, job } = setup();
    accept(RECT);
    calculate('1111111111111111');
    run(() => actions().approveGeometry(job().id));
    expect(job().operatorApproved).toBe(true);

    accept(LONGER);
    expect(job().operatorApproved).toBe(false);
    expect(job().operatorApprovedRevisionId).toBeNull();
  });

  it('clears the binding when the operator withdraws the approval', () => {
    const { accept, calculate, actions, run, job } = setup();
    accept(RECT);
    calculate('1111111111111111');
    run(() => actions().approveGeometry(job().id));
    run(() => actions().withdrawApproval(job().id));
    expect(job().operatorApproved).toBe(false);
    expect(job().operatorApprovedFingerprint).toBeNull();
    expect(job().operatorApprovedRevisionId).toBeNull();
    expect(job().operatorApprovedSnapshotId).toBeNull();
  });

  it('refuses a patch that tries to set the binding directly', () => {
    const { accept, calculate, actions, run, job } = setup();
    accept(RECT);
    calculate('1111111111111111');
    run(() =>
      actions().updateJob(job().id, {
        operatorApproved: true,
        operatorApprovedRevisionId: 'forged',
        operatorApprovedSnapshotId: 'forged',
      } as never),
    );
    expect(job().operatorApproved).toBe(false);
    expect(job().operatorApprovedRevisionId).toBeNull();
  });
});
