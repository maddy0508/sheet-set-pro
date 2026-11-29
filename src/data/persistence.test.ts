import { describe, expect, it } from 'vitest';
import { createInitialState } from '@/data/seed';
import type { AppState, SupplierExport } from '@/data/types';
import { buildSupplierOrder } from '@/domain/supplier';
import { completeOrderInput } from '@/domain/supplier.fixture';
import { COLLECTION_ORDER, TABLE_PLANS, diffState } from './persistence';

const businessId = '00000000-0000-4000-8000-000000000001';

const ORDER = buildSupplierOrder(completeOrderInput());

const exportRecord: SupplierExport = {
  id: 'eeeeeeee-1111-4111-8111-000000000001',
  jobId: 'j1',
  number: 'SO-0001',
  generatedAt: '2026-11-27T04:00:00.000Z',
  adapter: 'generic',
  format: 'pdf',
  state: 'READY',
  bomFingerprint: ORDER.provenance.bomFingerprint,
  calcInputFingerprint: 'in-abc',
  calcOutputFingerprint: 'out-def',
  engineVersion: '1.0.0',
  totalSheets: 16,
  totalSheetLengthMm: 57_600,
  payload: ORDER,
  createdAt: '2026-11-27T04:00:01.000Z',
};

function workspace(withExport: boolean): AppState {
  const base = createInitialState();
  return {
    ...base,
    customers: [
      {
        id: 'c1',
        name: 'Test Customer',
        contactName: null,
        email: null,
        phone: null,
        address: null,
        notes: '',
        sourceType: 'TEST',
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-01T00:00:00.000Z',
      },
    ],
    jobs: [
      {
        id: 'j1',
        customerId: 'c1',
        jobNumber: 'J-0001',
        title: 'Test roof',
        siteAddress: '',
        status: 'measured',
        notes: '',
        sourceType: 'TEST',
        profileId: null,
        crsEpsg: null,
        operatorApproved: false,
        colour: null,
        requiredBy: null,
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-01T00:00:00.000Z',
      },
    ],
    supplierExports: withExport ? [exportRecord] : [],
  };
}

describe('persistence plans', () => {
  it('covers every collection the workspace holds', () => {
    // A collection with a table plan but no place in the order is never written, never
    // read and never counted in a backup: it looks implemented and is not.
    expect([...COLLECTION_ORDER].sort()).toEqual(Object.keys(TABLE_PLANS).sort());
    expect(COLLECTION_ORDER).toContain('supplierExports');
  });

  it('writes a supplier export before the activity that describes it', () => {
    expect(COLLECTION_ORDER.indexOf('supplierExports')).toBeGreaterThan(COLLECTION_ORDER.indexOf('jobs'));
    expect(COLLECTION_ORDER.indexOf('supplierExports')).toBeLessThan(COLLECTION_ORDER.indexOf('activity'));
  });

  it('turns a new export into a supplier_exports row', () => {
    const changes = diffState(workspace(false), workspace(true), businessId);
    const change = changes.find((entry) => entry.collection === 'supplierExports');
    expect(change?.table).toBe('supplier_exports');
    expect(change?.upserts).toHaveLength(1);
    expect(change?.upserts[0]).toMatchObject({
      id: exportRecord.id,
      business_id: businessId,
      job_id: 'j1',
      number: 'SO-0001',
      state: 'READY',
      bom_fingerprint: ORDER.provenance.bomFingerprint,
      calc_output_fingerprint: 'out-def',
      total_sheets: 16,
    });
  });

  it('writes nothing for an export that has not changed', () => {
    expect(diffState(workspace(true), workspace(true), businessId)).toEqual([]);
  });

  it('reads an export row back with its fingerprints and payload intact', () => {
    const plan = TABLE_PLANS.supplierExports;
    const row = plan.toRow(exportRecord, businessId);
    const restored = plan.fromRow(row);
    expect(restored).toEqual(exportRecord);
    expect(restored.payload.provenance.calcOutputFingerprint).toBe('out-def');
    expect(restored.payload.lines[1].quantity).toBe('12.000');
  });
});
