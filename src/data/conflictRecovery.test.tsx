// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { AppStoreProvider, useStore } from '@/data/store';
import { buildRevision } from '@/domain/geometryRevision';
import { divideOutline } from '@/domain/roofPlanes';
import { degToMicro } from '@/domain/units';
import type { OutlinePoint } from '@/domain/outline';
import type { AppState, GeometryProvenance } from '@/data/types';
import { buildSavePayload } from './remote';
import { browserStore, type SavePayload } from './offline';
import { readConflicts, recordConflict, writeConflicts, type QueuedConflict } from './conflicts';

/**
 * Recovering a refused offline change.
 *
 * A second device's roof revision is refused because the server already holds that revision
 * number. The work must stay on the device, the operator must be able to see both versions,
 * and reapplying must produce a new draft revision — never a rewritten one, and never with an
 * old approval carried onto it.
 */

const wrapper = ({ children }: { children: ReactNode }) => <AppStoreProvider>{children}</AppStoreProvider>;

const PITCH = degToMicro(22.5);

const RECT: OutlinePoint[] = [
  { xMm: 0, yMm: 0 },
  { xMm: 8000, yMm: 0 },
  { xMm: 8000, yMm: 4000 },
  { xMm: 0, yMm: 4000 },
];

const WIDER: OutlinePoint[] = [
  { xMm: 0, yMm: 0 },
  { xMm: 9000, yMm: 0 },
  { xMm: 9000, yMm: 4500 },
  { xMm: 0, yMm: 4500 },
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
  const state = () => result.current.state;
  const run = <T,>(work: () => T): T => {
    let outcome!: T;
    act(() => {
      outcome = work();
    });
    return outcome;
  };

  let jobId = '';
  run(() => {
    const customer = actions().saveCustomer({ name: 'Conflict Customer', email: 'conflict@example.test' });
    jobId = actions().saveJob({ customerId: customer.id, title: 'Conflict roof' }).id;
  });

  /** The roof this device believes is current: revision 1, accepted, calculated and approved. */
  const acceptServerRoof = () => {
    const saved = run(() =>
      actions().saveGeometryRevision(jobId, {
        outline: RECT,
        planes: divideOutline(RECT, 'gable', { pitchMicrodeg: PITCH, fall: 'south' }),
        provenance: PROVENANCE,
      }),
    );
    expect(saved.ok).toBe(true);
    run(() => actions().acceptGeometryRevision(saved.revision!.id));
    run(() =>
      actions().recordSnapshot({
        jobId,
        inputFingerprint: 'aaaaaaaaaaaaaaaa',
        outputFingerprint: '1111111111111111',
        engineVersion: 'conflict-test/1',
        totalSheets: 10,
        totalSheetLengthMm: 20_000,
        areaMm2: 10_000_000,
        blockingIssues: 0,
        executedIn: 'client',
        isAuthoritative: false,
      }),
    );
    run(() => actions().approveGeometry(jobId));
    return saved.revision!;
  };

  return { result, actions, state, run, jobId: () => jobId, acceptServerRoof };
}

/** The revision the second device built offline, before it was refused. */
function offlineRevision(jobId: string, outline: OutlinePoint[]) {
  return buildRevision({
    id: 'rev-offline',
    jobId,
    revision: 1,
    outline,
    planes: divideOutline(outline, 'gable', { pitchMicrodeg: PITCH, fall: 'south' }),
    provenance: { ...PROVENANCE, method: 'Traced on the second device while offline.' },
    createdAt: '2026-11-30T09:00:00.000Z',
  });
}

/** The payload that device would have queued. */
function payloadFor(state: AppState, revision: ReturnType<typeof offlineRevision>): SavePayload {
  const payload = buildSavePayload(state, { ...state, geometryRevisions: [...state.geometryRevisions, revision] });
  if (!payload) throw new Error('the revision produced no payload');
  return payload;
}

function seedConflict(payload: SavePayload, jobId: string): QueuedConflict {
  const record = recordConflict(
    browserStore(),
    {
      id: 'queued-entry-1',
      queuedAt: '2026-11-30T09:00:00.000Z',
      label: 'roof_geometry_revisions',
      businessId: payload.businessId,
      business: payload.business,
      upserts: payload.upserts,
      deletes: payload.deletes,
    },
    {
      kind: 'revision',
      code: '23505',
      message: 'duplicate key value violates unique constraint "roof_geometry_revisions_business_id_job_id_revision_key"',
      revisionNumbers: [1],
      jobIds: [jobId],
    },
    '2026-11-30T09:00:00.000Z',
  );
  writeConflicts(browserStore(), [record]);
  return record;
}

beforeEach(() => {
  window.localStorage.clear();
});

describe('conflict recovery', () => {
  it('reapplies a refused revision as a new draft, numbered after the server version', () => {
    const { actions, state, run, jobId, acceptServerRoof } = setup();
    const server = acceptServerRoof();
    const job = () => state().jobs.find((item) => item.id === jobId())!;

    const conflict = seedConflict(payloadFor(state(), offlineRevision(jobId(), WIDER)), jobId());
    run(() => actions().refreshConflicts());

    const outcome = run(() => actions().reapplyConflict(conflict.id));
    expect(outcome.ok).toBe(true);
    expect(outcome.revisionId).toBeTruthy();

    const recovered = state().geometryRevisions.find((revision) => revision.id === outcome.revisionId)!;
    expect(recovered.revision).toBe(2);
    expect(recovered.state).toBe('DRAFT');
    expect(recovered.outline).toEqual(WIDER);
    expect(recovered.metrics.slopeAreaMm2).toBeGreaterThan(server.metrics.slopeAreaMm2);

    // The server's revision is untouched, and the approval still names it.
    const accepted = state().geometryRevisions.find((revision) => revision.id === server.id)!;
    expect(accepted.state).toBe('ACCEPTED');
    expect(job().operatorApproved).toBe(true);
    expect(job().operatorApprovedRevisionId).toBe(server.id);

    // The operator's original proposal is kept as the evidence of what was recovered.
    const [record] = readConflicts(browserStore());
    expect(record.status).toBe('resolved');
    expect(record.resolution).toBe('reapplied');
    expect(record.resolvedRevisionId).toBe(outcome.revisionId);
    expect(record.payload.upserts.roof_geometry_revisions[0].outline).toEqual(WIDER);

    expect(state().activity[0].detail).toMatch(/reapplied/i);
  });

  it('keeps the local work when the recovery itself cannot be built', () => {
    const { actions, state, run, jobId, acceptServerRoof } = setup();
    acceptServerRoof();

    // A proposal with no outline cannot become a revision, so recovery must refuse — and keep it.
    const payload = payloadFor(state(), offlineRevision(jobId(), WIDER));
    payload.upserts.roof_geometry_revisions[0].outline = [];
    const conflict = seedConflict(payload, jobId());
    run(() => actions().refreshConflicts());

    const outcome = run(() => actions().reapplyConflict(conflict.id));
    expect(outcome.ok).toBe(false);
    expect(outcome.message).toBeTruthy();

    const [record] = readConflicts(browserStore());
    expect(record.status).toBe('open');
    expect(record.payload.upserts.roof_geometry_revisions).toHaveLength(1);
    expect(state().geometryRevisions.filter((revision) => revision.jobId === jobId())).toHaveLength(1);
  });

  it('discards the local proposal only when asked, and records the decision', () => {
    const { actions, state, run, jobId, acceptServerRoof } = setup();
    const server = acceptServerRoof();
    const conflict = seedConflict(payloadFor(state(), offlineRevision(jobId(), WIDER)), jobId());
    run(() => actions().refreshConflicts());

    const outcome = run(() => actions().discardConflict(conflict.id));
    expect(outcome.ok).toBe(true);

    const [record] = readConflicts(browserStore());
    expect(record.status).toBe('resolved');
    expect(record.resolution).toBe('discarded');
    // The decision is auditable, and the server's roof is exactly as it was.
    expect(state().activity[0].detail).toMatch(/discarded/i);
    expect(state().geometryRevisions.find((revision) => revision.id === server.id)!.state).toBe('ACCEPTED');
    expect(state().geometryRevisions.filter((revision) => revision.jobId === jobId())).toHaveLength(1);
  });

  it('cannot reapply or discard the same conflict twice', () => {
    const { actions, state, run, jobId, acceptServerRoof } = setup();
    acceptServerRoof();
    const conflict = seedConflict(payloadFor(state(), offlineRevision(jobId(), WIDER)), jobId());
    run(() => actions().refreshConflicts());

    expect(run(() => actions().reapplyConflict(conflict.id)).ok).toBe(true);
    const second = run(() => actions().reapplyConflict(conflict.id));
    expect(second.ok).toBe(false);
    expect(second.message).toMatch(/already been resolved/i);
    expect(run(() => actions().discardConflict(conflict.id)).ok).toBe(false);
    expect(state().geometryRevisions.filter((revision) => revision.jobId === jobId())).toHaveLength(2);
  });

  it('shows the conflict on a fresh load of the application', () => {
    const { state, jobId, acceptServerRoof } = setup();
    acceptServerRoof();
    seedConflict(payloadFor(state(), offlineRevision(jobId(), WIDER)), jobId());

    // A reload is a new provider reading the same device storage.
    const reloaded = renderHook(() => useStore(), { wrapper });
    expect(reloaded.result.current.conflicts).toHaveLength(1);
    expect(reloaded.result.current.conflicts[0].jobId).toBe(jobId());
    expect(reloaded.result.current.sync.conflicts).toBe(1);
  });

  it('keeps a conflict for review without resolving it', () => {
    const { actions, state, run, jobId, acceptServerRoof } = setup();
    acceptServerRoof();
    const conflict = seedConflict(payloadFor(state(), offlineRevision(jobId(), WIDER)), jobId());
    run(() => actions().refreshConflicts());

    expect(run(() => actions().reviewConflict(conflict.id, 'Comparing the two outlines.')).ok).toBe(true);
    expect(readConflicts(browserStore())[0].status).toBe('reviewing');
    expect(readConflicts(browserStore())[0].note).toBe('Comparing the two outlines.');
    expect(run(() => actions().reapplyConflict(conflict.id)).ok).toBe(true);
  });

  it('refuses to reapply a change that is not a roof revision', () => {
    const { actions, run, jobId } = setup();
    const conflict = seedConflict(
      { businessId: 'biz-1', business: null, upserts: { jobs: [{ id: jobId(), status: 'quoted' }] }, deletes: {} },
      jobId(),
    );
    run(() => actions().refreshConflicts());

    const outcome = run(() => actions().reapplyConflict(conflict.id));
    expect(outcome.ok).toBe(false);
    expect(outcome.message).toMatch(/not a roof revision/i);
    expect(readConflicts(browserStore())[0].status).toBe('open');
  });
});
