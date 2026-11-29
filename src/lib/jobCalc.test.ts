import { describe, expect, it } from 'vitest';
import { computeJob } from './jobCalc';
import { VERIFIED_PROFILE, orderInput } from '@/domain/supplier.fixture';
import type { ReleaseInputs } from '@/domain/release';

const job = orderInput().job;

function compute(release: ReleaseInputs) {
  return computeJob({ job, planes: [], flashings: [], measurements: [], profile: VERIFIED_PROFILE, release });
}

const blocked: ReleaseInputs = {
  jobId: job.id,
  acceptedRevisionId: null,
  acceptedRevisionNumber: null,
  approval: null,
  snapshots: [],
};

const approved: ReleaseInputs = {
  jobId: job.id,
  acceptedRevisionId: 'rev-1',
  acceptedRevisionNumber: 1,
  approval: { revisionId: 'rev-1', snapshotId: 'snap-1', approvedAt: '2026-11-29T00:00:00.000Z' },
  snapshots: [
    {
      id: 'snap-1',
      jobId: job.id,
      createdAt: '2026-11-29T00:00:00.000Z',
      inputFingerprint: 'in',
      outputFingerprint: 'out',
      engineVersion: '1.0.0',
      totalSheets: 1,
      totalSheetLengthMm: 1000,
      areaMm2: 1,
      blockingIssues: 0,
      executedIn: 'client',
      isAuthoritative: false,
      geometryRevisionId: 'rev-1',
    },
  ],
};

describe('the order path carries the release blockers', () => {
  it('refuses an order when no calculation matches the geometry', () => {
    const blockers = compute(blocked).orderBlockers.join(' ');
    expect(blockers).toMatch(/No accepted roof geometry revision/);
  });

  it('drops the release blockers once a calculation matches an approved geometry', () => {
    const blockers = compute(approved).orderBlockers.join(' ');
    expect(blockers).not.toMatch(/roof revision/);
    expect(blockers).not.toMatch(/layout calculation/i);
  });
});
