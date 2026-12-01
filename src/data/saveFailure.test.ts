import { describe, expect, it } from 'vitest';
import type { SavePayload } from './offline';
import type { ServerState } from './conflicts';
import { classifySaveFailure, revisionNumbersIn, withServerEvidence } from './saveFailure';

/**
 * A refused save is not one kind of failure. Retrying a lost connection is right; retrying a
 * revision the server already holds would loop forever; and a change the database has already
 * applied must not be reported to the operator as a conflict at all.
 */

const revisionRow = (id: string, revision: number) => ({
  id,
  business_id: 'biz-1',
  job_id: 'job-1',
  revision,
  state: 'DRAFT',
  outline: [],
  planes: [],
  features: [],
  metrics: {},
  readiness: {},
  provenance: {},
  ai_proposal: null,
  operator_edits: 0,
  fingerprint: `fp-${revision}`,
  created_at: '2026-11-30T00:00:00.000Z',
  accepted_at: null,
  superseded_by_id: null,
});

const revisionPayload = (id = 'rev-local', revision = 3): SavePayload => ({
  businessId: 'biz-1',
  business: null,
  upserts: { roof_geometry_revisions: [revisionRow(id, revision)] },
  deletes: {},
});

const jobPayload = (): SavePayload => ({
  businessId: 'biz-1',
  business: null,
  upserts: { jobs: [{ id: 'job-1', status: 'measured' }] },
  deletes: {},
});

const serverState = (revisions: { id: string; revision: number }[]): ServerState => ({
  readAt: '2026-11-30T00:00:00.000Z',
  jobStatus: 'measured',
  acceptedRevisionId: null,
  revisions: revisions.map(({ id, revision }) => ({
    id,
    revision,
    state: 'ACCEPTED' as const,
    fingerprint: `fp-${revision}`,
    planeCount: 2,
    slopeAreaMm2: 1,
    createdAt: '2026-11-30T00:00:00.000Z',
    acceptedAt: '2026-11-30T00:00:00.000Z',
  })),
});

describe('classifySaveFailure', () => {
  it('calls a lost connection transient, so the change is retried rather than presented as a conflict', () => {
    expect(classifySaveFailure(new TypeError('Failed to fetch'), revisionPayload()).kind).toBe('transient');
    expect(classifySaveFailure({ message: 'fetch failed' }, jobPayload()).kind).toBe('transient');
  });

  it('calls a serialisation failure transient: the database wants the same write again', () => {
    const failure = classifySaveFailure({ code: '40001', message: 'could not serialize access' }, jobPayload());
    expect(failure.kind).toBe('transient');
  });

  it('calls a duplicate revision number a revision conflict when the change carries a roof revision', () => {
    const failure = classifySaveFailure(
      {
        code: '23505',
        message: 'duplicate key value violates unique constraint "roof_geometry_revisions_business_id_job_id_revision_key"',
        details: 'Key (business_id, job_id, revision)=(biz-1, job-1, 3) already exists.',
      },
      revisionPayload(),
    );
    expect(failure.kind).toBe('revision');
    expect(failure.revisionNumbers).toEqual([3]);
  });

  it('calls a duplicate key on an ordinary record a validation rejection', () => {
    const failure = classifySaveFailure(
      { code: '23505', message: 'duplicate key value violates unique constraint "customers_pkey"' },
      { businessId: 'biz-1', business: null, upserts: { customers: [{ id: 'c1' }] }, deletes: {} },
    );
    expect(failure.kind).toBe('validation');
  });

  it('treats a superseded-revision refusal as a revision conflict, not as invalid data', () => {
    const failure = classifySaveFailure(
      { code: '42501', message: 'A superseded geometry revision is history; save a new revision instead.' },
      revisionPayload(),
    );
    expect(failure.kind).toBe('revision');
  });

  it('calls a missing referenced record stale: the calculation no longer applies', () => {
    const failure = classifySaveFailure(
      {
        code: '23503',
        message: 'insert or update on table "calc_snapshots" violates foreign key constraint',
        details: 'Key (geometry_revision_id)=(rev-gone) is not present in table "roof_geometry_revisions".',
      },
      { businessId: 'biz-1', business: null, upserts: { calc_snapshots: [{ id: 's1' }] }, deletes: {} },
    );
    expect(failure.kind).toBe('stale');
  });

  it('calls a check violation a validation rejection', () => {
    const failure = classifySaveFailure(
      { code: '23514', message: 'new row for relation "jobs" violates check constraint "jobs_status_check"' },
      jobPayload(),
    );
    expect(failure.kind).toBe('validation');
  });

  it('treats an unrecognised refusal as non-retryable so the work is kept rather than dropped', () => {
    expect(classifySaveFailure(new Error('Saving the workspace (jobs): something went wrong'), jobPayload()).kind).toBe(
      'validation',
    );
  });

  it('reports which revision numbers a change would have written', () => {
    expect(revisionNumbersIn(revisionPayload('r1', 4))).toEqual([4]);
    expect(revisionNumbersIn(jobPayload())).toEqual([]);
  });
});

describe('withServerEvidence', () => {
  const conflict = classifySaveFailure(
    { code: '23505', message: 'duplicate key value violates unique constraint "roof_geometry_revisions_business_id_job_id_revision_key"' },
    revisionPayload('rev-local', 3),
  );

  it('recognises a resubmission the database already applied as a duplicate, not a conflict', () => {
    const failure = withServerEvidence(conflict, revisionPayload('rev-local', 3), serverState([{ id: 'rev-local', revision: 3 }]));
    expect(failure.kind).toBe('duplicate');
  });

  it('keeps it a revision conflict when the server holds that number from another device', () => {
    const failure = withServerEvidence(conflict, revisionPayload('rev-local', 3), serverState([{ id: 'rev-other', revision: 3 }]));
    expect(failure.kind).toBe('revision');
  });

  it('keeps it a revision conflict when the server could not be read', () => {
    expect(withServerEvidence(conflict, revisionPayload('rev-local', 3), null).kind).toBe('revision');
  });

  it('leaves other kinds alone', () => {
    const transient = classifySaveFailure(new TypeError('Failed to fetch'), revisionPayload());
    expect(withServerEvidence(transient, revisionPayload(), serverState([{ id: 'rev-local', revision: 3 }])).kind).toBe(
      'transient',
    );
  });
});
