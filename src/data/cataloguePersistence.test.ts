import { describe, expect, it } from 'vitest';
import { applyCatalogueEdit, verifyProfile } from '@/domain/catalogue';
import { COLLECTION_ORDER, TABLE_PLANS, diffState } from './persistence';
import { createInitialState } from './seed';
import type { AppState, CalcSnapshot, CatalogueProfile, CatalogueRevision } from './types';

const BUSINESS = '00000000-0000-4000-8000-000000000001';

function profile(overrides: Partial<CatalogueProfile> = {}): CatalogueProfile {
  return {
    ...createInitialState().catalogue[0],
    id: 'cat-real-1',
    manufacturer: 'Example Roofing',
    name: 'Corrugated 0.42',
    verificationState: 'VERIFIED',
    priceBasis: 'ENTERED',
    sourceType: 'REAL',
    sourceDocument: 'Installation manual',
    sourceRevision: 'Rev 4',
    verifiedAt: '2026-11-20T00:00:00.000Z',
    verifiedBy: 'Mitchell',
    revision: '2',
    ...overrides,
  };
}

function superseded(): CatalogueRevision {
  const verified = verifyProfile(
    profile({ revision: '1', effectiveCoverMm: 762 }),
    { verifiedAt: '2026-11-20T00:00:00.000Z', verifiedBy: 'Mitchell' },
  );
  const result = applyCatalogueEdit(
    verified,
    { effectiveCoverMm: 760 },
    { now: '2026-11-25T00:00:00.000Z', isReferenced: true, makeRevisionId: () => 'rev-1' },
  );
  return result.superseded!;
}

function workspace(): AppState {
  const base = createInitialState();
  return { ...base, company: { ...base.company, id: BUSINESS }, catalogueRevisions: [] };
}

describe('catalogue revisions are saved with the workspace', () => {
  it('has a table plan and sits in the collection order after the product it belongs to', () => {
    expect(TABLE_PLANS.catalogueRevisions.table).toBe('catalogue_revisions');
    expect(COLLECTION_ORDER).toContain('catalogueRevisions');
    expect(COLLECTION_ORDER.indexOf('catalogueRevisions')).toBeGreaterThan(COLLECTION_ORDER.indexOf('catalogue'));
    expect(COLLECTION_ORDER.indexOf('catalogueRevisions')).toBeLessThan(COLLECTION_ORDER.indexOf('jobs'));
  });

  it('survives a trip through the row mapping with its specification intact', () => {
    const record = superseded();
    const row = TABLE_PLANS.catalogueRevisions.toRow(record, BUSINESS);
    expect(row.business_id).toBe(BUSINESS);
    expect(row.profile_id).toBe('cat-real-1');
    expect(row.revision).toBe('1');
    expect(row.superseded_by_revision).toBe('2');

    const back = TABLE_PLANS.catalogueRevisions.fromRow(row);
    expect(back.spec.effectiveCoverMm).toBe(762);
    expect(back.spec.verificationState).toBe('VERIFIED');
    expect(back.spec.verifiedAt).toBe('2026-11-20T00:00:00.000Z');
    expect(back.spec.sourceDocument).toBe('Installation manual');
    expect(back).toEqual(record);
  });

  it('keeps the verification evidence on the product row', () => {
    const row = TABLE_PLANS.catalogue.toRow(profile(), BUSINESS);
    expect(row.source_type).toBe('REAL');
    expect(row.verified_at).toBe('2026-11-20T00:00:00.000Z');
    expect(row.verified_by).toBe('Mitchell');
    expect(row.source_document).toBe('Installation manual');
    expect(row.source_revision).toBe('Rev 4');
    expect(row.archived_at).toBeNull();

    const back = TABLE_PLANS.catalogue.fromRow(row);
    expect(back).toEqual(profile());
  });

  it('carries the product detail columns through the row mapping', () => {
    const record = profile({
      category: 'Roofing sheet',
      weightKgPerM2: 4.2,
      minLengthMm: 600,
      technicalNotes: 'Fasten per the printed manual.',
    });
    const row = TABLE_PLANS.catalogue.toRow(record, BUSINESS);
    expect(row.category).toBe('Roofing sheet');
    expect(row.weight_kg_per_m2).toBe(4.2);
    expect(row.min_length_mm).toBe(600);
    expect(row.technical_notes).toBe('Fasten per the printed manual.');
    expect(TABLE_PLANS.catalogue.fromRow(row)).toEqual(record);
  });

  it('reads an absent weight and minimum length back as not recorded, never as zero', () => {
    const record = profile({ weightKgPerM2: null, minLengthMm: null });
    const back = TABLE_PLANS.catalogue.fromRow(TABLE_PLANS.catalogue.toRow(record, BUSINESS));
    expect(back.weightKgPerM2).toBeNull();
    expect(back.minLengthMm).toBeNull();
  });

  it('writes a new revision as an insert and never as an update of the old one', () => {
    const before = workspace();
    const after = { ...before, catalogueRevisions: [superseded()] };
    const changes = diffState(before, after, BUSINESS);
    const catalogueChange = changes.find((change) => change.collection === 'catalogueRevisions');
    expect(catalogueChange?.table).toBe('catalogue_revisions');
    expect(catalogueChange?.upserts).toHaveLength(1);
    expect(catalogueChange?.deletes).toEqual([]);
  });

  it('records the product and revision a calculation priced against', () => {
    const snapshot: CalcSnapshot = {
      id: 'snap-1',
      jobId: 'job-1',
      createdAt: '2026-11-25T00:00:00.000Z',
      inputFingerprint: 'in',
      outputFingerprint: 'out',
      engineVersion: 'test',
      totalSheets: 4,
      totalSheetLengthMm: 14400,
      areaMm2: 43_200_000,
      blockingIssues: 0,
      executedIn: 'client',
      isAuthoritative: true,
      geometryRevisionId: null,
      profileId: 'cat-real-1',
      catalogueRevision: '2',
    };
    const row = TABLE_PLANS.snapshots.toRow(snapshot, BUSINESS);
    expect(row.profile_id).toBe('cat-real-1');
    expect(row.catalogue_revision).toBe('2');
    expect(TABLE_PLANS.snapshots.fromRow(row)).toEqual(snapshot);
  });
});
