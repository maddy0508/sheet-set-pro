import { describe, expect, it } from 'vitest';
import { TABLE_PLANS } from './persistence';
import type { Job } from './types';

const BUSINESS = '00000000-0000-4000-8000-000000000001';

const JOB: Job = {
  id: 'd0000000-0000-4000-8000-000000000001',
  customerId: 'c0000000-0000-4000-8000-000000000001',
  jobNumber: 'J-0001',
  title: 'Re-roof',
  siteAddress: '12 View Street, Bendigo VIC 3550',
  status: 'measured',
  notes: '',
  sourceType: 'REAL',
  profileId: null,
  crsEpsg: 7855,
  operatorApproved: false,
  operatorApprovedAt: null,
  operatorApprovedFingerprint: null,
  operatorApprovedRevisionId: null,
  operatorApprovedSnapshotId: null,
  gutterOverhangMm: 50,
  colour: null,
  requiredBy: null,
  createdAt: '2026-11-27T00:00:00.000Z',
  updatedAt: '2026-11-27T00:00:00.000Z',
};

describe('a job keeps its colour and required-by date through the row mapping', () => {
  it('round-trips both, and NULL stays NULL', () => {
    const base = JOB;
    const record = { ...base, colour: 'Monument Matt', requiredBy: '2026-12-05' };

    const row = TABLE_PLANS.jobs.toRow(record, BUSINESS);
    expect(row.colour).toBe('Monument Matt');
    expect(row.required_by).toBe('2026-12-05');

    expect(TABLE_PLANS.jobs.fromRow(row)).toEqual(record);

    const blank = { ...base, colour: null, requiredBy: null };
    const blankRow = TABLE_PLANS.jobs.toRow(blank, BUSINESS);
    expect(blankRow.colour).toBeNull();
    expect(blankRow.required_by).toBeNull();
    expect(TABLE_PLANS.jobs.fromRow(blankRow)).toEqual(blank);
  });

  it('reads a row written before the columns existed as not recorded, not as a guess', () => {
    const base = JOB;
    const row = TABLE_PLANS.jobs.toRow({ ...base, colour: null, requiredBy: null }, BUSINESS);
    const legacy = { ...row };
    delete legacy.colour;
    delete legacy.required_by;

    const back = TABLE_PLANS.jobs.fromRow(legacy);
    expect(back.colour).toBeNull();
    expect(back.requiredBy).toBeNull();
  });
});
