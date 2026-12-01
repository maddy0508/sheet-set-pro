import { describe, expect, it } from 'vitest';
import type { KeyValueStore, QueuedSave } from './offline';
import type { SaveFailure } from './saveFailure';
import {
  CONFLICTS_KEY,
  RESOLVED_CONFLICT_LIMIT,
  attachServerState,
  conflictsForJob,
  localProposalOf,
  markReviewing,
  readConflicts,
  recordConflict,
  resolveConflict,
  unresolvedConflicts,
} from './conflicts';

/**
 * A conflict is the operator's work, kept. It has to survive a reload, a restart and a failed
 * recovery attempt, so it lives in the same device storage as the queue and is only ever
 * removed by an explicit decision.
 */

function memoryStore(): KeyValueStore & { dump: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    dump: data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

const revisionEntry = (id = 'entry-1'): QueuedSave => ({
  id,
  queuedAt: '2026-11-30T09:00:00.000Z',
  label: 'roof_geometry_revisions',
  businessId: 'biz-1',
  business: null,
  upserts: {
    roof_geometry_revisions: [
      {
        id: 'rev-local',
        business_id: 'biz-1',
        job_id: 'job-1',
        revision: 3,
        state: 'DRAFT',
        outline: [
          { xMm: 0, yMm: 0 },
          { xMm: 8000, yMm: 0 },
          { xMm: 8000, yMm: 4000 },
          { xMm: 0, yMm: 4000 },
        ],
        planes: [{ id: 'P1' }, { id: 'P2' }],
        features: [],
        metrics: { slopeAreaMm2: 43_850_000 },
        readiness: { state: 'READY', blocking: [] },
        provenance: { kind: 'manual', method: 'Traced on site.' },
        ai_proposal: null,
        operator_edits: 4,
        fingerprint: 'fp-local',
        created_at: '2026-11-30T09:00:00.000Z',
        accepted_at: null,
        superseded_by_id: null,
      },
    ],
  },
  deletes: {},
});

const revisionFailure: SaveFailure = {
  kind: 'revision',
  code: '23505',
  message: 'duplicate key value violates unique constraint "roof_geometry_revisions_business_id_job_id_revision_key"',
  revisionNumbers: [3],
  jobIds: ['job-1'],
};

describe('conflict records', () => {
  it('keeps the whole queued change when a save is refused', () => {
    const store = memoryStore();
    const record = recordConflict(store, revisionEntry(), revisionFailure, '2026-11-30T09:30:00.000Z');

    expect(record).toMatchObject({
      kind: 'revision',
      status: 'open',
      jobId: 'job-1',
      businessId: 'biz-1',
      detectedAt: '2026-11-30T09:30:00.000Z',
      attempts: 1,
    });
    expect(record.payload.upserts.roof_geometry_revisions[0].outline).toHaveLength(4);
    expect(record.local).toMatchObject({ kind: 'geometry-revision', revision: 3, planeCount: 2, fingerprint: 'fp-local' });
  });

  it('survives a reload: a fresh read of the same storage returns it intact', () => {
    const store = memoryStore();
    recordConflict(store, revisionEntry(), revisionFailure);

    const reloaded = readConflicts(store);
    expect(reloaded).toHaveLength(1);
    expect(reloaded[0].payload.upserts.roof_geometry_revisions[0].id).toBe('rev-local');
    expect(reloaded[0].reason).toContain('duplicate key');
  });

  it('counts a repeated failure of the same change instead of storing it twice', () => {
    const store = memoryStore();
    const first = recordConflict(store, revisionEntry(), revisionFailure, '2026-11-30T09:00:00.000Z');
    const second = recordConflict(store, revisionEntry(), revisionFailure, '2026-11-30T10:00:00.000Z');

    expect(second.id).toBe(first.id);
    expect(second.attempts).toBe(2);
    expect(second.lastAttemptAt).toBe('2026-11-30T10:00:00.000Z');
    expect(readConflicts(store)).toHaveLength(1);
  });

  it('records what the server held when the conflict was found', () => {
    const store = memoryStore();
    const record = recordConflict(store, revisionEntry(), revisionFailure);
    const next = attachServerState(store, record.id, {
      readAt: '2026-11-30T09:05:00.000Z',
      jobStatus: 'measured',
      acceptedRevisionId: 'rev-server',
      revisions: [
        {
          id: 'rev-server',
          revision: 3,
          state: 'ACCEPTED',
          fingerprint: 'fp-server',
          planeCount: 2,
          slopeAreaMm2: 43_900_000,
          createdAt: '2026-11-30T08:00:00.000Z',
          acceptedAt: '2026-11-30T08:30:00.000Z',
        },
      ],
    });

    expect(next[0].server?.revisions[0]).toMatchObject({ id: 'rev-server', revision: 3, state: 'ACCEPTED' });
    expect(next[0].server?.acceptedRevisionId).toBe('rev-server');
  });

  it('can be marked as being reviewed without losing anything', () => {
    const store = memoryStore();
    const record = recordConflict(store, revisionEntry(), revisionFailure);
    const [reviewing] = markReviewing(store, record.id, 'Comparing on the roof outline tab.');

    expect(reviewing.status).toBe('reviewing');
    expect(reviewing.note).toBe('Comparing on the roof outline tab.');
    expect(reviewing.payload.upserts.roof_geometry_revisions).toHaveLength(1);
    expect(unresolvedConflicts(readConflicts(store))).toHaveLength(1);
  });

  it('keeps a resolved conflict as the record of what the operator decided', () => {
    const store = memoryStore();
    const record = recordConflict(store, revisionEntry(), revisionFailure);
    resolveConflict(store, record.id, 'reapplied', {
      revisionId: 'rev-recovered',
      note: 'Reapplied as revision 4.',
      at: '2026-11-30T11:00:00.000Z',
    });

    const [resolved] = readConflicts(store);
    expect(resolved).toMatchObject({
      status: 'resolved',
      resolution: 'reapplied',
      resolvedRevisionId: 'rev-recovered',
      resolvedAt: '2026-11-30T11:00:00.000Z',
    });
    // The operator's original work is still there, as the evidence of what was recovered.
    expect(resolved.payload.upserts.roof_geometry_revisions[0].outline).toHaveLength(4);
    expect(unresolvedConflicts(readConflicts(store))).toEqual([]);
  });

  it('keeps only a bounded number of resolved records', () => {
    const store = memoryStore();
    for (let index = 0; index < RESOLVED_CONFLICT_LIMIT + 5; index += 1) {
      const record = recordConflict(store, revisionEntry(`entry-${index}`), revisionFailure);
      resolveConflict(store, record.id, 'discarded');
    }
    expect(readConflicts(store)).toHaveLength(RESOLVED_CONFLICT_LIMIT);
  });

  it('never loses a conflict to corrupt storage', () => {
    const store = memoryStore();
    store.setItem(CONFLICTS_KEY, '{not json');
    expect(readConflicts(store)).toEqual([]);

    store.setItem(CONFLICTS_KEY, JSON.stringify([{ id: 'x' }, null, { id: 'y', payload: null }]));
    expect(readConflicts(store)).toEqual([]);
  });

  it('finds the conflicts that belong to one job', () => {
    const store = memoryStore();
    recordConflict(store, revisionEntry('entry-1'), revisionFailure);
    recordConflict(
      store,
      { ...revisionEntry('entry-2'), upserts: { jobs: [{ id: 'job-2', status: 'quoted' }] } },
      { ...revisionFailure, jobIds: ['job-2'], revisionNumbers: [] },
    );

    expect(conflictsForJob(readConflicts(store), 'job-1')).toHaveLength(1);
    expect(conflictsForJob(readConflicts(store), 'job-2')).toHaveLength(1);
    expect(conflictsForJob(readConflicts(store), 'job-3')).toEqual([]);
  });

  it('describes a change that is not a roof revision without pretending it is one', () => {
    const proposal = localProposalOf({
      businessId: 'biz-1',
      business: null,
      upserts: { jobs: [{ id: 'job-1', status: 'quoted' }] },
      deletes: {},
    });

    expect(proposal).toMatchObject({ kind: 'other', revision: null, tables: ['jobs'] });
  });
});
