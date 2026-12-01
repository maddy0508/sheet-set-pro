import { describe, expect, it } from 'vitest';
import type { CalcSnapshot, CatalogueProfile, Job } from '@/data/types';
import {
  CatalogueError,
  applyCatalogueEdit,
  archiveProfile,
  catalogueReferences,
  deriveVerificationState,
  isOrderGrade,
  missingEvidence,
  missingSpecifications,
  nextRevisionLabel,
  orderGradeBlockers,
  revokeVerification,
  stampCatalogueRevision,
  verifyProfile,
} from './catalogue';

const NOW = '2026-11-28T09:00:00.000Z';

function complete(overrides: Partial<CatalogueProfile> = {}): CatalogueProfile {
  return {
    id: 'cat-1',
    manufacturer: 'Example Roofing Pty Ltd',
    name: 'Example Corrugated 0.42',
    category: 'Roofing sheet',
    material: 'Zinc/aluminium coated steel',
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
    verificationState: 'PLACEHOLDER',
    priceBasis: 'ENTERED',
    sourceType: 'REAL',
    sourceNote: 'Read from the printed installation manual.',
    sourceDocument: 'Example Roofing installation manual',
    sourceRevision: 'Rev 4',
    technicalNotes: 'Fix with the manufacturer fastener pattern.',
    verifiedAt: null,
    verifiedBy: '',
    effectiveFrom: '2026-07-01',
    revision: '1',
    archivedAt: null,
    ...overrides,
  };
}

const verified = (overrides: Partial<CatalogueProfile> = {}): CatalogueProfile =>
  verifyProfile(complete(overrides), { verifiedAt: NOW, verifiedBy: 'Mitchell' });

describe('what a specification still needs', () => {
  it('names every value a calculation cannot be produced without', () => {
    const sparse = complete({ effectiveCoverMm: null, minPitchDeg: null, material: '', sheetPriceCentsPerM: null });
    expect(missingSpecifications(sparse)).toEqual([
      'material',
      'effective cover width',
      'minimum pitch',
      'sheet rate',
    ]);
    expect(missingSpecifications(complete())).toEqual([]);
  });

  it('names the evidence that has not been recorded', () => {
    expect(missingEvidence(complete())).toEqual(['who verified it', 'verification date']);
    expect(missingEvidence(complete({ sourceDocument: '', sourceRevision: '' }))).toEqual([
      'source document',
      'document revision',
      'who verified it',
      'verification date',
    ]);
    expect(missingEvidence(verified())).toEqual([]);
  });

  it('treats a zero as an entered value, not a missing one', () => {
    expect(missingSpecifications(complete({ lapLongitudinalMm: 0, fixingPerSheet: 0 }))).toEqual([]);
  });
});

describe('verification state is derived, never typed in', () => {
  it('starts as a placeholder and becomes partial once values arrive', () => {
    expect(deriveVerificationState({ ...complete(), effectiveCoverMm: null, material: '' })).toBe('PARTIAL');
    expect(deriveVerificationState({ ...complete({ name: '' , manufacturer: '', category: '', material: '', thicknessMm: null, weightKgPerM2: null, effectiveCoverMm: null, minPitchDeg: null, maxLengthMm: null, minLengthMm: null, lapLongitudinalMm: null, lapTransverseMm: null, fixingPerSheet: null, sheetPriceCentsPerM: null, flashingGirthMm: null }) })).toBe('PLACEHOLDER');
  });

  it('keeps synthetic development data a placeholder however complete it looks', () => {
    const synthetic = complete({ sourceType: 'SYNTHETIC', priceBasis: 'SYNTHETIC', verifiedAt: NOW, verifiedBy: 'Mitchell' });
    expect(deriveVerificationState(synthetic)).toBe('PLACEHOLDER');
    expect(isOrderGrade({ ...synthetic, verificationState: 'VERIFIED' })).toBe(false);
  });

  it('verifies a test record but never lets it reach order grade', () => {
    const record = verified({ sourceType: 'TEST' });
    expect(deriveVerificationState(record)).toBe('VERIFIED');
    expect(isOrderGrade(record)).toBe(false);
    expect(orderGradeBlockers(record).join(' ')).toMatch(/test record/i);
  });

  it('is verified only when every value and every piece of evidence is present', () => {
    const record = verified();
    expect(record.verificationState).toBe('VERIFIED');
    expect(record.verifiedAt).toBe(NOW);
    expect(record.verifiedBy).toBe('Mitchell');
    expect(isOrderGrade(record)).toBe(true);
  });
});

describe('verification is an explicit operator act', () => {
  it('refuses to verify an incomplete specification and says what is missing', () => {
    expect(() => verifyProfile(complete({ maxLengthMm: null }), { verifiedAt: NOW, verifiedBy: 'Mitchell' })).toThrow(
      /specification incomplete \(maximum sheet length\)/i,
    );
  });

  it('refuses to verify without a source document, a document revision or a name', () => {
    expect(() =>
      verifyProfile(complete({ sourceDocument: '' }), { verifiedAt: NOW, verifiedBy: 'Mitchell' }),
    ).toThrow(CatalogueError);
    expect(() =>
      verifyProfile(complete({ sourceRevision: '  ' }), { verifiedAt: NOW, verifiedBy: 'Mitchell' }),
    ).toThrow(/document revision/);
    expect(() => verifyProfile(complete(), { verifiedAt: NOW, verifiedBy: ' ' })).toThrow(/record who checked/i);
  });

  it('refuses to verify a record priced from synthetic development data', () => {
    expect(() =>
      verifyProfile(complete({ sourceType: 'SYNTHETIC', priceBasis: 'SYNTHETIC' }), {
        verifiedAt: NOW,
        verifiedBy: 'Mitchell',
      }),
    ).toThrow(/synthetic demonstration record/i);
  });

  it('refuses to verify an archived product', () => {
    const archived = archiveProfile(complete(), NOW);
    expect(() => verifyProfile(archived, { verifiedAt: NOW, verifiedBy: 'Mitchell' })).toThrow(/archived/i);
  });

  it('can be withdrawn without losing the record or its evidence', () => {
    const withdrawn = revokeVerification(verified());
    expect(withdrawn.verifiedAt).toBeNull();
    expect(withdrawn.verifiedBy).toBe('');
    expect(withdrawn.verificationState).toBe('PARTIAL');
    expect(withdrawn.sourceDocument).toBe('Example Roofing installation manual');
    expect(isOrderGrade(withdrawn)).toBe(false);
  });
});

describe('changing a specification keeps the old one', () => {
  it('supersedes the verified specification and demands a fresh verification', () => {
    const current = verified();
    const { profile, superseded } = applyCatalogueEdit(
      current,
      { effectiveCoverMm: 760 },
      { now: NOW, isReferenced: true, makeRevisionId: () => 'rev-1' },
    );

    expect(profile.revision).toBe('2');
    expect(profile.effectiveCoverMm).toBe(760);
    expect(profile.verifiedAt).toBeNull();
    expect(profile.verificationState).toBe('PARTIAL');
    expect(superseded).not.toBeNull();
    expect(superseded!.revision).toBe('1');
    expect(superseded!.supersededByRevision).toBe('2');
    expect(superseded!.spec.effectiveCoverMm).toBe(762);
    expect(superseded!.spec.verifiedAt).toBe(NOW);
    expect(superseded!.spec.verificationState).toBe('VERIFIED');
  });

  it('treats a weight, a minimum length or a category as part of the specification', () => {
    const current = verified();
    const weighed = applyCatalogueEdit(
      current,
      { weightKgPerM2: 4.35 },
      { now: NOW, isReferenced: false, makeRevisionId: () => 'rev-1' },
    );
    expect(weighed.profile.revision).toBe('2');
    expect(weighed.profile.weightKgPerM2).toBe(4.35);
    expect(weighed.profile.verifiedAt).toBeNull();
    expect(weighed.superseded!.spec.weightKgPerM2).toBe(4.2);

    const shortened = applyCatalogueEdit(
      current,
      { minLengthMm: 900 },
      { now: NOW, isReferenced: false, makeRevisionId: () => 'rev-2' },
    );
    expect(shortened.profile.revision).toBe('2');
    expect(shortened.superseded!.spec.minLengthMm).toBe(600);

    const recategorised = applyCatalogueEdit(
      current,
      { category: 'Wall cladding' },
      { now: NOW, isReferenced: false, makeRevisionId: () => 'rev-3' },
    );
    expect(recategorised.profile.revision).toBe('2');
    expect(recategorised.superseded!.spec.category).toBe('Roofing sheet');

    const annotated = applyCatalogueEdit(
      current,
      { technicalNotes: 'Not for coastal use.' },
      { now: NOW, isReferenced: false, makeRevisionId: () => 'rev-4' },
    );
    expect(annotated.profile.revision).toBe('2');
    expect(annotated.superseded!.spec.technicalNotes).toBe('Fix with the manufacturer fastener pattern.');
  });

  it('will not verify a product whose category, weight or minimum length is unrecorded', () => {
    const record = complete({ category: '', weightKgPerM2: null, minLengthMm: null });
    expect(missingSpecifications(record)).toEqual([
      'product category',
      'weight per square metre',
      'minimum sheet length',
    ]);
    expect(() => verifyProfile(record, { verifiedAt: NOW, verifiedBy: 'Mitchell' })).toThrow(
      /product category, weight per square metre, minimum sheet length/,
    );
  });

  it('leaves the record alone when nothing changed', () => {
    const current = verified();
    const result = applyCatalogueEdit(
      current,
      { effectiveCoverMm: current.effectiveCoverMm },
      { now: NOW, isReferenced: true, makeRevisionId: () => 'rev-1' },
    );
    expect(result.profile).toBe(current);
    expect(result.superseded).toBeNull();
  });

  it('corrects a draft nobody has used yet in place, without inventing history', () => {
    const draft = complete({ effectiveCoverMm: null, maxLengthMm: null });
    const { profile, superseded } = applyCatalogueEdit(
      draft,
      { effectiveCoverMm: 762 },
      { now: NOW, isReferenced: false, makeRevisionId: () => 'rev-1' },
    );
    expect(superseded).toBeNull();
    expect(profile.revision).toBe('1');
    expect(profile.effectiveCoverMm).toBe(762);
  });

  it('keeps history for a draft that a job already points at', () => {
    const draft = complete({ revision: '1' });
    const { superseded } = applyCatalogueEdit(
      draft,
      { sheetPriceCentsPerM: 2400 },
      { now: NOW, isReferenced: true, makeRevisionId: () => 'rev-1' },
    );
    expect(superseded?.spec.sheetPriceCentsPerM).toBe(2350);
  });

  it('refuses to edit an archived product', () => {
    expect(() =>
      applyCatalogueEdit(archiveProfile(complete(), NOW), { coating: 'AZ200' }, {
        now: NOW,
        isReferenced: false,
        makeRevisionId: () => 'rev-1',
      }),
    ).toThrow(/archived/i);
  });

  it('numbers revisions from any starting label', () => {
    expect(nextRevisionLabel('1')).toBe('2');
    expect(nextRevisionLabel('17')).toBe('18');
    expect(nextRevisionLabel('dev-1')).toBe('1');
  });
});

describe('why a product cannot be used for order-grade work', () => {
  it('explains the missing values for an incomplete record', () => {
    const blockers = orderGradeBlockers(complete({ effectiveCoverMm: null, material: '' }));
    expect(blockers.join(' ')).toMatch(/Specification incomplete: material, effective cover width/);
  });

  it('explains the missing evidence for a complete but unverified record', () => {
    const blockers = orderGradeBlockers(complete());
    expect(blockers.join(' ')).toMatch(/Verification evidence missing/);
    expect(blockers.join(' ')).toMatch(/not been verified by the operator/);
  });

  it('explains synthetic pricing and archival', () => {
    expect(orderGradeBlockers(complete({ sourceType: 'SYNTHETIC' })).join(' ')).toMatch(/synthetic demonstration record/);
    expect(orderGradeBlockers(archiveProfile(verified(), NOW)).join(' ')).toMatch(/archived/);
  });

  it('says nothing when the product is verified', () => {
    expect(orderGradeBlockers(verified())).toEqual([]);
  });
});

describe('tracing a product back to the work that used it', () => {
  const job = { id: 'job-1', jobNumber: 'J-0001', title: 'Example job', profileId: 'cat-1' } as Job;
  const snapshot = {
    id: 'snap-1',
    jobId: 'job-1',
    createdAt: NOW,
    profileId: 'cat-1',
    catalogueRevision: '1',
  } as CalcSnapshot;

  it('lists the jobs and calculations that reference the product', () => {
    const references = catalogueReferences('cat-1', {
      jobs: [job, { ...job, id: 'job-2', profileId: 'cat-2' } as Job],
      snapshots: [snapshot, { ...snapshot, id: 'snap-2', profileId: 'cat-2' } as CalcSnapshot],
      catalogueRevisions: [
        { id: 'r1', profileId: 'cat-1', revision: '1', supersededAt: NOW, supersededByRevision: '2', spec: complete() },
        { id: 'r2', profileId: 'cat-2', revision: '1', supersededAt: NOW, supersededByRevision: '2', spec: complete() },
      ],
    });
    expect(references.jobs.map((row) => row.id)).toEqual(['job-1']);
    expect(references.calculations.map((row) => row.id)).toEqual(['snap-1']);
    expect(references.calculations[0].catalogueRevision).toBe('1');
    expect(references.revisions.map((row) => row.id)).toEqual(['r1']);
  });

  it('stamps a calculation with the product and revision it priced against', () => {
    const stamped = stampCatalogueRevision({ jobId: 'job-1' } as CalcSnapshot, [job], [complete()]);
    expect(stamped.profileId).toBe('cat-1');
    expect(stamped.catalogueRevision).toBe('1');

    // A job without a chosen product records nothing rather than guessing one.
    expect(stampCatalogueRevision({ jobId: 'job-9' } as CalcSnapshot, [job], [complete()])).toEqual({ jobId: 'job-9' });

    // An existing stamp is kept even after the product moves on.
    const existing = { jobId: 'job-1', profileId: 'cat-1', catalogueRevision: '1' } as CalcSnapshot;
    expect(stampCatalogueRevision(existing, [job], [complete({ revision: '4' })])).toBe(existing);
  });
});
