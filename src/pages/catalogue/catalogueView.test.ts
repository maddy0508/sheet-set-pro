import { describe, expect, it } from 'vitest';
import type { CatalogueProfile, CatalogueRevision } from '@/data/types';
import {
  ALL_MANUFACTURERS,
  catalogueCounts,
  describeSpecification,
  filterCatalogue,
  manufacturersOf,
  matchesFilter,
  revisionHistory,
  searchableText,
  selectableProfiles,
  sortCatalogue,
} from './catalogueView';

function profile(overrides: Partial<CatalogueProfile> = {}): CatalogueProfile {
  return {
    id: 'cat-1',
    manufacturer: 'Example Roofing',
    name: 'Corrugated 0.42',
    category: 'Roofing sheet',
    material: 'Steel',
    thicknessMm: 0.42,
    coating: 'AZ150',
    weightKgPerM2: 4.2,
    effectiveCoverMm: 762,
    minPitchDeg: 5,
    maxLengthMm: 8200,
    minLengthMm: 600,
    lapLongitudinalMm: 0,
    lapTransverseMm: 150,
    sheetPriceCentsPerM: 2350,
    fixingPerSheet: 12,
    flashingGirthMm: 200,
    verificationState: 'VERIFIED',
    priceBasis: 'ENTERED',
    sourceType: 'REAL',
    sourceNote: '',
    sourceDocument: 'Installation manual',
    sourceRevision: 'Rev 4',
    technicalNotes: 'Fasten per the printed manual.',
    verifiedAt: '2026-11-20T00:00:00.000Z',
    verifiedBy: 'Mitchell',
    effectiveFrom: '2026-07-01',
    revision: '1',
    archivedAt: null,
    ...overrides,
  };
}

const RECORDS = [
  profile({
    id: 'a',
    name: 'Corrugated 0.42',
    verificationState: 'VERIFIED',
    technicalNotes: 'Fasten per the fastener pattern.',
  }),
  profile({
    id: 'b',
    name: 'Standing Seam 0.55',
    category: 'Wall cladding',
    manufacturer: 'Another Supplier',
    verificationState: 'PARTIAL',
    sourceDocument: '',
  }),
  profile({ id: 'c', name: 'Synthetic Example', manufacturer: 'SYNTHETIC — example', verificationState: 'PLACEHOLDER' }),
  profile({ id: 'd', name: 'Retired Profile', archivedAt: '2026-10-01T00:00:00.000Z', verificationState: 'PARTIAL' }),
];

describe('finding a product in the catalogue', () => {
  it('searches the name, manufacturer, material and the source document', () => {
    expect(searchableText(RECORDS[0])).toContain('installation manual');
    const byName = filterCatalogue(RECORDS, { text: 'standing', filter: 'all', manufacturer: ALL_MANUFACTURERS });
    expect(byName.map((row) => row.id)).toEqual(['b']);
    const bySource = filterCatalogue(RECORDS, { text: 'rev 4', filter: 'all', manufacturer: ALL_MANUFACTURERS });
    expect(bySource.map((row) => row.id)).toContain('a');
    const byManufacturer = filterCatalogue(RECORDS, {
      text: '',
      filter: 'all',
      manufacturer: 'SYNTHETIC — example',
    });
    expect(byManufacturer.map((row) => row.id)).toEqual(['c']);
  });

  it('finds a product by its category or by a technical note', () => {
    expect(searchableText(RECORDS[0])).toContain('roofing sheet');
    const byCategory = filterCatalogue(RECORDS, { text: 'cladding', filter: 'all', manufacturer: ALL_MANUFACTURERS });
    expect(byCategory.map((row) => row.id)).toEqual(['b']);
    const byNote = filterCatalogue(RECORDS, { text: 'fastener pattern', filter: 'all', manufacturer: ALL_MANUFACTURERS });
    expect(byNote.map((row) => row.id)).toEqual(['a']);
  });

  it('filters by status without leaking archived records into the working lists', () => {
    expect(matchesFilter(RECORDS[3], 'verified')).toBe(false);
    expect(matchesFilter(RECORDS[3], 'archived')).toBe(true);
    const unusable = filterCatalogue(RECORDS, { text: '', filter: 'unusable', manufacturer: ALL_MANUFACTURERS });
    expect(unusable.map((row) => row.id)).toEqual(['b', 'c']);
  });

  it('counts each status for the summary line', () => {
    expect(catalogueCounts(RECORDS)).toEqual({ all: 4, verified: 1, partial: 1, placeholder: 1, archived: 1 });
  });

  it('lists manufacturers once each, alphabetically', () => {
    expect(manufacturersOf(RECORDS)).toEqual(['Another Supplier', 'Example Roofing', 'SYNTHETIC — example']);
  });

  it('puts archived records last and otherwise groups by manufacturer', () => {
    expect(sortCatalogue(RECORDS).map((row) => row.id)).toEqual(['b', 'a', 'c', 'd']);
    expect(selectableProfiles(RECORDS).map((row) => row.id)).toEqual(['b', 'a', 'c']);
  });
});

describe('showing what a stored revision said', () => {
  const revision = (overrides: Partial<CatalogueRevision> = {}): CatalogueRevision => ({
    id: 'r1',
    profileId: 'cat-1',
    revision: '1',
    supersededAt: '2026-11-25T02:00:00.000Z',
    supersededByRevision: '2',
    spec: { ...profile(), effectiveCoverMm: 760 },
    ...overrides,
  });

  it('describes a revision in the values that decide what gets ordered', () => {
    expect(describeSpecification(revision().spec)).toBe('760 mm cover · 5° min pitch · 8200 mm max length · 2350c/m sheet rate · verified');
  });

  it('says plainly when a stored value was never set', () => {
    expect(describeSpecification({ ...profile(), effectiveCoverMm: null, maxLengthMm: null })).toContain('not set');
  });

  it('orders the history newest first and labels what replaced it', () => {
    const rows = revisionHistory(
      [
        revision({ id: 'r1', revision: '1' }),
        revision({ id: 'r2', revision: '2', supersededAt: '2026-11-26T02:00:00.000Z' }),
        revision({ id: 'other', profileId: 'cat-2' }),
      ],
      'cat-1',
    );
    expect(rows.map((row) => row.id)).toEqual(['r2', 'r1']);
    expect(rows[0].label).toBe('revision 2');
    expect(rows[0].replacedBy).toBe('revision 2');
    expect(rows[0].supersededOn).toBe('2026-11-26');
  });
});
