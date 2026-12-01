import type { CatalogueProfile, CatalogueRevision } from '@/data/types';

export type CatalogueFilter = 'all' | 'verified' | 'partial' | 'placeholder' | 'archived' | 'unusable';

export type CatalogueQuery = {
  text: string;
  filter: CatalogueFilter;
  manufacturer: string;
};

export const ALL_MANUFACTURERS = 'all';

export function searchableText(profile: CatalogueProfile): string {
  return [
    profile.name,
    profile.manufacturer,
    profile.category,
    profile.material,
    profile.coating,
    profile.sourceDocument,
    profile.sourceRevision,
    profile.sourceNote,
    profile.technicalNotes,
    profile.revision,
  ]
    .join(' ')
    .toLowerCase();
}

/** Archived records are listed last; everything else is grouped by manufacturer, then name. */
export function sortCatalogue(profiles: CatalogueProfile[]): CatalogueProfile[] {
  return [...profiles].sort((a, b) => {
    if ((a.archivedAt === null) !== (b.archivedAt === null)) return a.archivedAt === null ? -1 : 1;
    const byManufacturer = a.manufacturer.localeCompare(b.manufacturer);
    if (byManufacturer !== 0) return byManufacturer;
    return a.name.localeCompare(b.name);
  });
}

export function matchesFilter(profile: CatalogueProfile, filter: CatalogueFilter): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'archived':
      return profile.archivedAt !== null;
    case 'verified':
      return profile.archivedAt === null && profile.verificationState === 'VERIFIED';
    case 'partial':
      return profile.archivedAt === null && profile.verificationState === 'PARTIAL';
    case 'placeholder':
      return profile.archivedAt === null && profile.verificationState === 'PLACEHOLDER';
    case 'unusable':
      return profile.archivedAt === null && profile.verificationState !== 'VERIFIED';
  }
}

export function filterCatalogue(profiles: CatalogueProfile[], query: CatalogueQuery): CatalogueProfile[] {
  const text = query.text.trim().toLowerCase();
  const matched = profiles.filter((profile) => {
    if (!matchesFilter(profile, query.filter)) return false;
    if (query.manufacturer !== ALL_MANUFACTURERS && profile.manufacturer !== query.manufacturer) return false;
    if (text === '') return true;
    return searchableText(profile).includes(text);
  });
  return sortCatalogue(matched);
}

export function manufacturersOf(profiles: CatalogueProfile[]): string[] {
  return [...new Set(profiles.map((profile) => profile.manufacturer).filter((name) => name.trim() !== ''))].sort((a, b) =>
    a.localeCompare(b),
  );
}

export type CatalogueCounts = {
  all: number;
  verified: number;
  partial: number;
  placeholder: number;
  archived: number;
};

export function catalogueCounts(profiles: CatalogueProfile[]): CatalogueCounts {
  return {
    all: profiles.length,
    verified: profiles.filter((profile) => matchesFilter(profile, 'verified')).length,
    partial: profiles.filter((profile) => matchesFilter(profile, 'partial')).length,
    placeholder: profiles.filter((profile) => matchesFilter(profile, 'placeholder')).length,
    archived: profiles.filter((profile) => matchesFilter(profile, 'archived')).length,
  };
}

export function revisionHistory(revisions: CatalogueRevision[], profileId: string) {
  return revisions
    .filter((revision) => revision.profileId === profileId)
    .sort(
      (a, b) =>
        Number.parseInt(b.revision, 10) - Number.parseInt(a.revision, 10) ||
        b.supersededAt.localeCompare(a.supersededAt),
    )
    .map((revision) => ({
      ...revision,
      label: `revision ${revision.revision}`,
      replacedBy: `revision ${revision.supersededByRevision}`,
      supersededOn: revision.supersededAt.slice(0, 10),
    }));
}

/** A one-line description of a stored revision, in the values that decide what gets ordered. */
export function describeSpecification(spec: CatalogueRevision['spec']): string {
  const value = (input: number | null, unit: string) => (input === null ? 'not set' : `${input}${unit}`);
  return [
    `${value(spec.effectiveCoverMm, ' mm')} cover`,
    `${value(spec.minPitchDeg, '°')} min pitch`,
    `${value(spec.maxLengthMm, ' mm')} max length`,
    `${value(spec.sheetPriceCentsPerM, 'c/m')} sheet rate`,
    spec.verificationState.toLowerCase(),
  ].join(' · ');
}

/** Products a job may choose from: archived records are hidden. */
export function selectableProfiles(profiles: CatalogueProfile[]): CatalogueProfile[] {
  return sortCatalogue(profiles.filter((profile) => profile.archivedAt === null));
}
