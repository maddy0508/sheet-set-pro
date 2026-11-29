import { describe, expect, it } from 'vitest';
import { buildRevision } from '@/domain/geometryRevision';
import { divideOutline } from '@/domain/roofPlanes';
import { degToMicro } from '@/domain/units';
import { COLLECTION_ORDER, TABLE_PLANS, diffState } from './persistence';
import { createInitialState } from './seed';
import type { AppState, CalcSnapshot } from './types';

const BUSINESS = '00000000-0000-4000-8000-000000000001';

const RECT = [
  { xMm: 0, yMm: 0 },
  { xMm: 6000, yMm: 0 },
  { xMm: 6000, yMm: 4000 },
  { xMm: 0, yMm: 4000 },
];

function revision() {
  return buildRevision({
    id: 'rev-1',
    jobId: 'job-1',
    revision: 1,
    outline: RECT,
    planes: divideOutline(RECT, 'gable', { pitchMicrodeg: degToMicro(22.5), fall: 'south' }),
    provenance: {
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
      method: 'Entered on site.',
    },
    operatorEdits: 0,
    createdAt: '2026-11-28T00:00:00.000Z',
  });
}

function workspace(): AppState {
  const base = createInitialState();
  return { ...base, company: { ...base.company, id: BUSINESS }, geometryRevisions: [] };
}

describe('geometry revisions are saved with the workspace', () => {
  it('has a table plan and a place in the collection order', () => {
    expect(TABLE_PLANS.geometryRevisions.table).toBe('roof_geometry_revisions');
    // A plan with no order entry is a collection nothing ever writes.
    expect(COLLECTION_ORDER).toContain('geometryRevisions');
  });

  it('survives a trip through the row mapping unchanged', () => {
    const record = revision();
    const row = TABLE_PLANS.geometryRevisions.toRow(record, BUSINESS);
    expect(row.business_id).toBe(BUSINESS);
    expect(row.job_id).toBe('job-1');
    expect(row.state).toBe('DRAFT');
    expect(row.ai_proposal).toBeNull();
    expect(row.accepted_at).toBeNull();

    const back = TABLE_PLANS.geometryRevisions.fromRow(row);
    expect(back).toEqual(record);
  });

  it('is sent as a new row and as a delete, in dependency order', () => {
    const before = workspace();
    const after: AppState = { ...before, geometryRevisions: [revision()] };
    const changes = diffState(before, after, BUSINESS);
    expect(changes.map((change) => change.collection)).toEqual(['geometryRevisions']);
    expect(changes[0].upserts[0].revision).toBe(1);

    const removed = diffState(after, before, BUSINESS);
    expect(removed).toEqual([
      { collection: 'geometryRevisions', table: 'roof_geometry_revisions', upserts: [], deletes: ['rev-1'] },
    ]);

    const order = COLLECTION_ORDER.indexOf('geometryRevisions');
    expect(order).toBeGreaterThan(COLLECTION_ORDER.indexOf('planes'));
    expect(order).toBeLessThan(COLLECTION_ORDER.indexOf('activity'));
  });

  it('records which geometry revision a calculation was made from', () => {
    const snapshot: CalcSnapshot = {
      id: 'snap-1',
      jobId: 'job-1',
      createdAt: '2026-11-28T00:00:00.000Z',
      inputFingerprint: 'input',
      outputFingerprint: 'output',
      engineVersion: 'engine-1',
      totalSheets: 12,
      totalSheetLengthMm: 60_000,
      areaMm2: 20_000_000,
      blockingIssues: 0,
      executedIn: 'client',
      isAuthoritative: false,
      geometryRevisionId: 'rev-1',
    };
    const row = TABLE_PLANS.snapshots.toRow(snapshot, BUSINESS);
    expect(row.geometry_revision_id).toBe('rev-1');
    expect(TABLE_PLANS.snapshots.fromRow(row).geometryRevisionId).toBe('rev-1');

    const withoutGeometry = TABLE_PLANS.snapshots.toRow({ ...snapshot, geometryRevisionId: undefined }, BUSINESS);
    expect(withoutGeometry.geometry_revision_id).toBeNull();
    expect(TABLE_PLANS.snapshots.fromRow(withoutGeometry).geometryRevisionId).toBeNull();
  });
});
