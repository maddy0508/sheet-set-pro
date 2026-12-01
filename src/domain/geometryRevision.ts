import type { Plane } from '@/data/types';
import { imageryIssues, type ImageryRecord } from './imagery';
import {
  outlineAreaMm2,
  outlinePerimeterMm,
  simplifyOutline,
  validateOutline,
  type OutlinePoint,
} from './outline';
import {
  applyFeatureOverrides,
  geometryReadiness,
  planeFeatures,
  planeGeometry,
  planeSlopeAreaMm2,
  totalPlanAreaMm2,
  type PlaneDraft,
  type PlaneFeature,
} from './roofPlanes';
import { fingerprint } from './units';

/**
 * A geometry revision: exactly what the roof was understood to be, and when.
 *
 * A roof is edited many times before a job is priced, so the geometry cannot be a single
 * mutable record. Each save is a revision; each acceptance names one revision as the geometry
 * the job is calculated from. Superseding moves the pointer, it never edits or deletes what
 * was accepted before, because the measurements, the quote and the issued documents were all
 * made from it.
 */

export type GeometryKind = 'aerial' | 'manual' | 'plan';

export type GeometryProvenance = {
  kind: GeometryKind;
  /** The imagery this came from, by name or URL. The image itself is never stored here. */
  imageRef: string | null;
  imageWidthPx: number | null;
  imageHeightPx: number | null;
  /** Ground sample distance of the imagery, when the operator declared or the fit implied one. */
  groundSampleMmPerPx: number | null;
  /** Projected CRS of the plan frame, such as 7855 for MGA2020 zone 55. */
  crsEpsg: number | null;
  georeferencing: 'declared_gsd' | 'control_points' | 'none';
  controlPointResidualRm: number | null;
  aiModels: { name: string; version: string }[];
  capturedAt: string | null;
  /**
   * The imagery the outline was traced over: its source, provider, capture date and what its
   * licence allows. Aerial geometry cannot be measured without it, and a licence never stands
   * in for a verified measurement.
   */
  imagery: ImageryRecord | null;
  /** What the geometry is based on, in the operator's words. */
  method: string;
};

export type GeometryRevisionState = 'DRAFT' | 'ACCEPTED' | 'SUPERSEDED';

export type GeometryMetrics = {
  outlineAreaMm2: number;
  perimeterMm: number;
  planAreaMm2: number;
  slopeAreaMm2: number;
  planeCount: number;
  minPitchMicrodeg: number | null;
  maxPitchMicrodeg: number | null;
};

export type GeometryReadinessState = {
  state: 'READY' | 'BLOCKED';
  blocking: string[];
  warnings: string[];
};

export type AiProposal = {
  outline: OutlinePoint[];
  planes: PlaneDraft[];
  models: { name: string; version: string }[];
};

export type GeometryRevision = {
  id: string;
  jobId: string;
  /** Consecutive within a job, for the operator: revision 3 follows revision 2. */
  revision: number;
  state: GeometryRevisionState;
  outline: OutlinePoint[];
  planes: PlaneDraft[];
  features: PlaneFeature[];
  metrics: GeometryMetrics;
  readiness: GeometryReadinessState;
  provenance: GeometryProvenance;
  aiProposal: AiProposal | null;
  operatorEdits: number;
  fingerprint: string;
  createdAt: string;
  acceptedAt: string | null;
  supersededById: string | null;
};

export type BuildRevisionInput = {
  id: string;
  jobId: string;
  revision: number;
  outline: OutlinePoint[];
  planes: PlaneDraft[];
  provenance: GeometryProvenance;
  aiProposal?: AiProposal | null;
  operatorEdits?: number;
  createdAt: string;
  featureOverrides?: { key: string; kind: PlaneFeature['kind'] }[];
};

export class GeometryRevisionError extends Error {
  readonly code: 'OUTLINE_INVALID' | 'NOT_FOUND' | 'BLOCKED' | 'NOT_PLANE_COMPATIBLE' | 'DUPLICATE_NUMBER';

  constructor(code: GeometryRevisionError['code'], message: string) {
    super(message);
    this.name = 'GeometryRevisionError';
    this.code = code;
  }
}

function assertScale(provenance: GeometryProvenance): string | null {
  if (provenance.kind !== 'aerial') return null;
  if (provenance.groundSampleMmPerPx === null && provenance.georeferencing !== 'control_points') {
    return 'The aerial geometry has no ground scale, so it is an image-space proposal and cannot be measured.';
  }
  if (provenance.groundSampleMmPerPx !== null && provenance.groundSampleMmPerPx <= 0) {
    return 'The imagery scale is not a positive number of millimetres per pixel.';
  }
  return null;
}

function metricsFor(outline: OutlinePoint[], planes: PlaneDraft[]): GeometryMetrics {
  const pitches = planes.map((plane) => plane.pitchMicrodeg);
  return {
    outlineAreaMm2: outlineAreaMm2(outline),
    perimeterMm: outlinePerimeterMm(outline),
    planAreaMm2: totalPlanAreaMm2(planes),
    slopeAreaMm2: planes.reduce((sum, plane) => sum + planeSlopeAreaMm2(plane), 0),
    planeCount: planes.length,
    minPitchMicrodeg: pitches.length === 0 ? null : Math.min(...pitches),
    maxPitchMicrodeg: pitches.length === 0 ? null : Math.max(...pitches),
  };
}

export function buildRevision(input: BuildRevisionInput): GeometryRevision {
  const outline = simplifyOutline(input.outline);
  const report = validateOutline(outline);
  if (!report.isValid) {
    throw new GeometryRevisionError(
      'OUTLINE_INVALID',
      `The roof outline cannot be saved: ${report.issues.find((issue) => issue.severity === 'blocking')?.message ?? 'it is not a closed shape.'}`,
    );
  }
  const planes = input.planes.map((plane) => ({ ...plane, boundary: simplifyOutline(plane.boundary) }));
  const features = applyFeatureOverrides(planeFeatures(planes), input.featureOverrides ?? []);
  const readinessBase = geometryReadiness(outline, planes);
  const scaleIssue = assertScale(input.provenance);
  const imagery =
    input.provenance.kind === 'aerial'
      ? imageryIssues(input.provenance.imagery)
      : { blocking: [], warnings: [] };
  const blocking = [...(scaleIssue ? [scaleIssue] : []), ...imagery.blocking, ...readinessBase.blocking];
  const readiness: GeometryReadinessState = {
    state: blocking.length === 0 ? 'READY' : 'BLOCKED',
    blocking,
    warnings: [...readinessBase.warnings, ...imagery.warnings],
  };

  return {
    id: input.id,
    jobId: input.jobId,
    revision: input.revision,
    state: 'DRAFT',
    outline,
    planes,
    features,
    metrics: metricsFor(outline, planes),
    readiness,
    provenance: input.provenance,
    aiProposal: input.aiProposal ?? null,
    operatorEdits: input.operatorEdits ?? 0,
    fingerprint: fingerprint({
      outline,
      planes: planes.map((plane) => ({
        id: plane.id,
        boundary: plane.boundary,
        pitchMicrodeg: plane.pitchMicrodeg,
        fall: plane.fall,
      })),
      features: features.map((feature) => ({ key: feature.key, kind: feature.kind })),
    }),
    createdAt: input.createdAt,
    acceptedAt: null,
    supersededById: null,
  };
}

/**
 * A calculation records the geometry it was made from, so a printed layout can be traced back to
 * the roof it described. An existing stamp is never replaced: a snapshot belongs to the revision
 * that produced it, not to whichever revision happens to be accepted later.
 */
export function stampGeometryRevision<T extends { jobId: string; geometryRevisionId?: string | null }>(
  snapshot: T,
  revisions: GeometryRevision[],
): T {
  if (snapshot.geometryRevisionId) return snapshot;
  const accepted = acceptedRevision(revisions, snapshot.jobId);
  return accepted ? { ...snapshot, geometryRevisionId: accepted.id } : snapshot;
}

export function nextRevisionNumber(revisions: GeometryRevision[], jobId?: string): number {
  const scoped = jobId ? revisions.filter((revision) => revision.jobId === jobId) : revisions;
  return scoped.reduce((highest, revision) => Math.max(highest, revision.revision), 0) + 1;
}

export type AcceptanceResult = {
  revisions: GeometryRevision[];
  /** The planes to write into the job's roof model. Empty when nothing had to change. */
  planes: Plane[];
};

/**
 * Accept a revision: it becomes the geometry the job is measured from, and the revision it
 * replaces is superseded rather than overwritten.
 */
export function acceptRevision(
  revisions: GeometryRevision[],
  revisionId: string,
  options: { now: string; makePlaneId: () => string },
): AcceptanceResult {
  const target = revisions.find((revision) => revision.id === revisionId);
  if (!target) throw new GeometryRevisionError('NOT_FOUND', 'That geometry revision is no longer part of this job.');
  if (target.state === 'ACCEPTED') return { revisions, planes: [] };
  if (target.readiness.state === 'BLOCKED') {
    throw new GeometryRevisionError(
      'BLOCKED',
      `This geometry cannot be accepted yet: ${target.readiness.blocking.join(' ')}`,
    );
  }

  const planes: Plane[] = target.planes.map((draft) => {
    const geometry = planeGeometry(draft);
    if (!geometry) {
      throw new GeometryRevisionError(
        'NOT_PLANE_COMPATIBLE',
        `Plane ${draft.id} is not a shape the roof model can draw.`,
      );
    }
    return { ...geometry, ref: draft.id, id: options.makePlaneId(), jobId: target.jobId };
  });

  const next = revisions.map((revision) => {
    if (revision.id === target.id) {
      return { ...revision, state: 'ACCEPTED' as const, acceptedAt: options.now, supersededById: null };
    }
    if (revision.jobId === target.jobId && revision.state === 'ACCEPTED') {
      return { ...revision, state: 'SUPERSEDED' as const, supersededById: target.id };
    }
    return revision;
  });

  return { revisions: next, planes };
}

/** Copy a revision into a new draft, so an earlier proposal can be corrected without rewriting it. */
export function restoreRevision(
  revisions: GeometryRevision[],
  revisionId: string,
  options: { id: string; now: string },
): GeometryRevision {
  const source = revisions.find((revision) => revision.id === revisionId);
  if (!source) throw new GeometryRevisionError('NOT_FOUND', 'That geometry revision is no longer part of this job.');
  return buildRevision({
    id: options.id,
    jobId: source.jobId,
    revision: nextRevisionNumber(revisions, source.jobId),
    outline: source.outline,
    planes: source.planes,
    provenance: {
      ...source.provenance,
      method: `${source.provenance.method} Restored from revision ${source.revision} on ${options.now.slice(0, 10)}.`,
    },
    aiProposal: source.aiProposal,
    operatorEdits: source.operatorEdits,
    createdAt: options.now,
  });
}

export type RevisionComparison = {
  outlineChanged: boolean;
  planeCountChanged: boolean;
  slopeAreaDeltaMm2: number;
  planAreaDeltaMm2: number;
  pitchChangedPlanes: string[];
  summary: string[];
};

export function compareRevisions(before: GeometryRevision, after: GeometryRevision): RevisionComparison {
  const outlineChanged =
    JSON.stringify(before.outline) !== JSON.stringify(after.outline) ||
    before.metrics.outlineAreaMm2 !== after.metrics.outlineAreaMm2;
  const planeCountChanged = before.planes.length !== after.planes.length;
  const beforePitch = new Map(before.planes.map((plane) => [plane.id, plane.pitchMicrodeg]));
  const pitchChangedPlanes = after.planes
    .filter((plane) => beforePitch.has(plane.id) && beforePitch.get(plane.id) !== plane.pitchMicrodeg)
    .map((plane) => plane.id);

  const summary: string[] = [];
  if (outlineChanged) summary.push('the outline changed');
  if (planeCountChanged) summary.push(`the plane count went from ${before.planes.length} to ${after.planes.length}`);
  if (pitchChangedPlanes.length > 0) summary.push(`pitch changed on ${pitchChangedPlanes.join(', ')}`);
  const areaDelta = after.metrics.slopeAreaMm2 - before.metrics.slopeAreaMm2;
  if (areaDelta !== 0) summary.push(`roof area changed by ${(areaDelta / 1_000_000).toFixed(2)} m²`);
  if (summary.length === 0) summary.push('no measurable change');

  return {
    outlineChanged,
    planeCountChanged,
    slopeAreaDeltaMm2: areaDelta,
    planAreaDeltaMm2: after.metrics.planAreaMm2 - before.metrics.planAreaMm2,
    pitchChangedPlanes,
    summary,
  };
}

/** The revision a job is calculated from, if any. */
export function acceptedRevision(revisions: GeometryRevision[], jobId: string): GeometryRevision | null {
  return revisions.find((revision) => revision.jobId === jobId && revision.state === 'ACCEPTED') ?? null;
}

/** Drafts and superseded revisions, newest first, for the history list. */
export function revisionHistory(revisions: GeometryRevision[], jobId: string): GeometryRevision[] {
  return revisions
    .filter((revision) => revision.jobId === jobId)
    .slice()
    .sort((a, b) => b.revision - a.revision);
}
