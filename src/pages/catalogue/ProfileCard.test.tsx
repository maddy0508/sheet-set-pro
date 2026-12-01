import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { CatalogueProfile } from '@/data/types';
import { ProfileCard } from './ProfileCard';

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

const render = (record: CatalogueProfile) =>
  renderToStaticMarkup(
    <ProfileCard
      profile={record}
      jobsUsing={2}
      calculationsUsing={3}
      revisionCount={1}
      actions={{ onOpen: () => {}, onArchive: () => {}, onRestore: () => {} }}
    />,
  );

describe('the catalogue card', () => {
  it('shows a verified product as usable for order grade, with its evidence', () => {
    const html = render(profile());
    expect(html).toContain('Verified');
    expect(html).toContain('Order grade available');
    expect(html).toContain('Installation manual');
    expect(html).not.toContain('Not usable for order grade');
  });

  it('shows the category, the weight and the minimum length with the specification', () => {
    const html = render(profile());
    expect(html).toContain('Roofing sheet');
    expect(html).toContain('4.2 kg/m²');
    expect(html).toContain('600 mm');
  });

  it('says a weight or a minimum length is not recorded rather than showing a number', () => {
    const html = render(profile({ weightKgPerM2: null, minLengthMm: null }));
    expect(html).toContain('data-testid="profile-weight">Weight: —<');
    expect(html).toContain('data-testid="profile-min-length">Min length: —<');
    expect(html).not.toContain('kg/m²');
  });

  it('names what blocks an unverified product', () => {
    const html = render(profile({ verificationState: 'PARTIAL', sourceDocument: '', verifiedAt: null, verifiedBy: '' }));
    expect(html).toContain('Not usable for order grade');
    expect(html).toContain('Verification evidence missing');
    expect(html).toContain('2 jobs use this product');
    expect(html).toContain('3 calculations');
  });

  it('labels synthetic and archived records so they cannot be mistaken for real data', () => {
    const html = render(profile({ sourceType: 'SYNTHETIC', verificationState: 'PLACEHOLDER', archivedAt: '2026-10-01T00:00:00.000Z' }));
    expect(html).toContain('Synthetic');
    expect(html).toContain('Archived');
    expect(html).toContain('synthetic demonstration record');
    expect(html).toContain('Restore');
  });

  it('shows a missing value as not set rather than inventing one', () => {
    const html = render(profile({ effectiveCoverMm: null, maxLengthMm: null }));
    expect(html).toContain('Not set');
  });
});
