import type { CalcSnapshot, CatalogueProfile, CatalogueRevision, CatalogueSpecification, Job } from '@/data/types';

export const REQUIRED_SPECIFICATIONS: { key: keyof CatalogueSpecification; label: string }[] = [
  { key: 'manufacturer', label: 'manufacturer' },
  { key: 'name', label: 'product name' },
  { key: 'category', label: 'product category' },
  { key: 'material', label: 'material' },
  { key: 'thicknessMm', label: 'base metal thickness' },
  { key: 'weightKgPerM2', label: 'weight per square metre' },
  { key: 'effectiveCoverMm', label: 'effective cover width' },
  { key: 'minPitchDeg', label: 'minimum pitch' },
  { key: 'maxLengthMm', label: 'maximum sheet length' },
  { key: 'minLengthMm', label: 'minimum sheet length' },
  { key: 'lapLongitudinalMm', label: 'longitudinal lap' },
  { key: 'lapTransverseMm', label: 'transverse lap' },
  { key: 'fixingPerSheet', label: 'fixing rule' },
  { key: 'sheetPriceCentsPerM', label: 'sheet rate' },
  { key: 'flashingGirthMm', label: 'flashing girth' },
];

export const EVIDENCE_REQUIREMENTS: { key: keyof CatalogueSpecification; label: string }[] = [
  { key: 'sourceDocument', label: 'source document' },
  { key: 'sourceRevision', label: 'document revision' },
  { key: 'verifiedBy', label: 'who verified it' },
];

export class CatalogueError extends Error {
  constructor(
    message: string,
    readonly code: 'not_verifiable' | 'archived' | 'unknown_profile',
  ) {
    super(message);
    this.name = 'CatalogueError';
  }
}

const isBlank = (value: unknown): boolean =>
  value === null || value === undefined || (typeof value === 'string' && value.trim() === '');

/** The specification values a calculation reads. Verification metadata is not part of it. */
export function specificationOf(profile: CatalogueSpecification): CatalogueSpecification {
  const { manufacturer, name, category, material, thicknessMm, coating, weightKgPerM2 } = profile;
  const { effectiveCoverMm, minPitchDeg, maxLengthMm, minLengthMm } = profile;
  const { lapLongitudinalMm, lapTransverseMm, sheetPriceCentsPerM, fixingPerSheet, flashingGirthMm } = profile;
  const {
    verificationState,
    priceBasis,
    sourceType,
    sourceNote,
    sourceDocument,
    sourceRevision,
    technicalNotes,
    verifiedAt,
    verifiedBy,
    effectiveFrom,
  } = profile;
  return {
    manufacturer,
    name,
    category,
    material,
    thicknessMm,
    coating,
    weightKgPerM2,
    effectiveCoverMm,
    minPitchDeg,
    maxLengthMm,
    minLengthMm,
    lapLongitudinalMm,
    lapTransverseMm,
    sheetPriceCentsPerM,
    fixingPerSheet,
    flashingGirthMm,
    verificationState,
    priceBasis,
    sourceType,
    sourceNote,
    sourceDocument,
    sourceRevision,
    technicalNotes,
    verifiedAt,
    verifiedBy,
    effectiveFrom,
  };
}

export function missingSpecifications(profile: CatalogueSpecification): string[] {
  return REQUIRED_SPECIFICATIONS.filter(({ key }) => isBlank(profile[key])).map(({ label }) => label);
}

export function missingEvidence(profile: CatalogueSpecification): string[] {
  const missing = EVIDENCE_REQUIREMENTS.filter(({ key }) => isBlank(profile[key])).map(({ label }) => label);
  if (isBlank(profile.verifiedAt)) missing.push('verification date');
  return missing;
}

/**
 * The stored state is always derived, so a product cannot be labelled verified by editing a field.
 * Synthetic development records stay a placeholder however complete they look.
 */
export function deriveVerificationState(
  profile: CatalogueSpecification,
): CatalogueSpecification['verificationState'] {
  if (profile.sourceType === 'SYNTHETIC') return 'PLACEHOLDER';
  if (missingSpecifications(profile).length === 0 && missingEvidence(profile).length === 0) return 'VERIFIED';
  const entered = REQUIRED_SPECIFICATIONS.some(({ key }) => !isBlank(profile[key]));
  return entered ? 'PARTIAL' : 'PLACEHOLDER';
}

/** Everything that stops this product being used for order-grade work, in operator language. */
export function orderGradeBlockers(profile: CatalogueProfile): string[] {
  const blockers: string[] = [];
  if (profile.archivedAt !== null) blockers.push('This product is archived. Restore it before using it on a job.');
  if (profile.sourceType === 'SYNTHETIC') {
    blockers.push('This is a synthetic demonstration record, so it can never be used for real work.');
  }
  if (profile.sourceType === 'TEST') {
    blockers.push('This is a test record, kept only to exercise the workflow. A real specification must replace it.');
  }
  const missing = missingSpecifications(profile);
  if (missing.length > 0) blockers.push(`Specification incomplete: ${missing.join(', ')}.`);
  if (deriveVerificationState(profile) !== 'VERIFIED') {
    const evidence = missingEvidence(profile);
    if (evidence.length > 0) blockers.push(`Verification evidence missing: ${evidence.join(', ')}.`);
    if (profile.sourceType !== 'SYNTHETIC' && missing.length === 0) {
      blockers.push('The specification has not been verified by the operator.');
    }
  }
  return blockers;
}

export function isOrderGrade(profile: CatalogueProfile): boolean {
  return orderGradeBlockers(profile).length === 0;
}

export function isSelectable(profile: CatalogueProfile): boolean {
  return profile.archivedAt === null;
}

/** An explicit operator action. Refused unless every value and every piece of evidence is present. */
export function verifyProfile(
  profile: CatalogueProfile,
  input: { verifiedAt: string; verifiedBy: string },
): CatalogueProfile {
  if (profile.archivedAt !== null) {
    throw new CatalogueError('An archived product cannot be verified. Restore it first.', 'archived');
  }
  if (profile.sourceType === 'SYNTHETIC') {
    throw new CatalogueError(
      'A synthetic demonstration record cannot be verified. Enter the manufacturer data and the business pricing first.',
      'not_verifiable',
    );
  }
  const missing = missingSpecifications(profile);
  if (missing.length > 0) {
    throw new CatalogueError(`Cannot verify: specification incomplete (${missing.join(', ')}).`, 'not_verifiable');
  }
  if (!input.verifiedBy.trim()) {
    throw new CatalogueError('Cannot verify: record who checked the specification.', 'not_verifiable');
  }
  const candidate = { ...profile, verifiedAt: input.verifiedAt, verifiedBy: input.verifiedBy.trim() };
  const evidence = missingEvidence(candidate);
  if (evidence.length > 0) {
    throw new CatalogueError(`Cannot verify: evidence missing (${evidence.join(', ')}).`, 'not_verifiable');
  }
  return { ...candidate, verificationState: deriveVerificationState(candidate) };
}

export function revokeVerification(profile: CatalogueProfile): CatalogueProfile {
  const next = { ...profile, verifiedAt: null, verifiedBy: '' };
  return { ...next, verificationState: deriveVerificationState(next) };
}

export function archiveProfile(profile: CatalogueProfile, at: string | null): CatalogueProfile {
  return { ...profile, archivedAt: at };
}

export function nextRevisionLabel(current: string): string {
  const parsed = Number.parseInt(current, 10);
  return Number.isFinite(parsed) ? String(parsed + 1) : '1';
}

/** Set by the application, never by the operator, so they cannot make a revision on their own. */
const DERIVED_SPECIFICATION_KEYS: (keyof CatalogueSpecification)[] = ['verificationState', 'verifiedAt', 'verifiedBy'];

export type SpecificationEdit = Partial<Omit<CatalogueSpecification, 'verificationState' | 'verifiedAt'>>;

export type EditResult = {
  profile: CatalogueProfile;
  /** The specification that was replaced, when the edit created a new revision. */
  superseded: CatalogueRevision | null;
};

/**
 * Apply an operator's edits. A changed specification loses its verification: the numbers the
 * operator checked are not the numbers in the record any more. A record that is verified, or that
 * a job or calculation already points at, keeps its previous specification as a revision; a draft
 * nobody has used yet is simply corrected in place.
 */
export function applyCatalogueEdit(
  profile: CatalogueProfile,
  changes: SpecificationEdit,
  options: { now: string; isReferenced: boolean; makeRevisionId: () => string },
): EditResult {
  if (profile.archivedAt !== null) {
    throw new CatalogueError('An archived product cannot be edited. Restore it first.', 'archived');
  }

  const before = specificationOf(profile);
  const merged: CatalogueSpecification = { ...before, ...changes };
  // Every value the operator enters counts, so a field added later cannot be edited without a
  // revision. The verification stamp is derived, not entered, so it is not part of the comparison.
  const changed = (Object.keys(before) as (keyof CatalogueSpecification)[])
    .filter((key) => !DERIVED_SPECIFICATION_KEYS.includes(key))
    .some((key) => JSON.stringify(merged[key]) !== JSON.stringify(before[key]));

  if (!changed) return { profile, superseded: null };

  const keepsHistory = profile.verifiedAt !== null || options.isReferenced || profile.revision !== '1';
  if (!keepsHistory) {
    const inPlace = { ...profile, ...changes };
    return { profile: { ...inPlace, verificationState: deriveVerificationState(inPlace) }, superseded: null };
  }

  const superseded: CatalogueRevision = {
    id: options.makeRevisionId(),
    profileId: profile.id,
    revision: profile.revision,
    supersededAt: options.now,
    supersededByRevision: nextRevisionLabel(profile.revision),
    spec: specificationOf(profile),
  };

  const next: CatalogueProfile = {
    ...profile,
    ...changes,
    revision: nextRevisionLabel(profile.revision),
    verifiedAt: null,
    verifiedBy: '',
  };

  return { profile: { ...next, verificationState: deriveVerificationState(next) }, superseded };
}

export type CatalogueReferences = {
  jobs: { id: string; jobNumber: string; title: string }[];
  calculations: { id: string; jobId: string; createdAt: string; catalogueRevision: string | null }[];
  revisions: CatalogueRevision[];
};

/** Which jobs, which calculations and which earlier revisions point at this product. */
export function catalogueReferences(
  profileId: string,
  state: { jobs: Job[]; snapshots: CalcSnapshot[]; catalogueRevisions: CatalogueRevision[] },
): CatalogueReferences {
  return {
    jobs: state.jobs
      .filter((job) => job.profileId === profileId)
      .map((job) => ({ id: job.id, jobNumber: job.jobNumber, title: job.title })),
    calculations: state.snapshots
      .filter((snapshot) => snapshot.profileId === profileId)
      .map((snapshot) => ({
        id: snapshot.id,
        jobId: snapshot.jobId,
        createdAt: snapshot.createdAt,
        catalogueRevision: snapshot.catalogueRevision ?? null,
      })),
    revisions: state.catalogueRevisions
      .filter((revision) => revision.profileId === profileId)
      .sort((a, b) => b.supersededAt.localeCompare(a.supersededAt)),
  };
}

/** A calculation records the product and revision it priced against, so it can be traced later. */
export function stampCatalogueRevision<T extends Pick<CalcSnapshot, 'jobId'> & Partial<CalcSnapshot>>(
  snapshot: T,
  jobs: Job[],
  profiles: CatalogueProfile[],
): T {
  if (snapshot.catalogueRevision) return snapshot;
  const job = jobs.find((candidate) => candidate.id === snapshot.jobId);
  const profile = profiles.find((candidate) => candidate.id === job?.profileId);
  if (!profile) return snapshot;
  return { ...snapshot, profileId: profile.id, catalogueRevision: profile.revision };
}
