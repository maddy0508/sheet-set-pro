import type { AnalysisResult, Candidate } from '@/data/aiService';
import { pixelToMap, type AffineTransform } from './geo';
import { isSimpleOutline, outlineAreaMm2, simplifyOutline, type OutlinePoint } from './outline';
import {
  divideOutline,
  planePlanAreaMm2,
  type DivideStrategy,
  type PlaneDraft,
} from './roofPlanes';
import type { GeometryProvenance } from './geometryRevision';
import type { ImageryRecord } from './imagery';
import type { Fall } from './roof3d';

/**
 * What the AI proposes, and what it does not.
 *
 * The service answers in image pixels. A pixel becomes a length only through a calibration, so
 * an uncalibrated proposal stays an outline in image space and is refused as a measurement
 * rather than scaled by eye. Pitch is never inferred from a photograph: it is the operator's
 * input, or it is missing.
 *
 * Plane segmentation is taken from the service when it tiles the outline, and discarded when it
 * does not. A discarded proposal is reported, because a silent fallback would look like the AI
 * had agreed with the operator.
 */

export type ProposalBlockerCode = 'NO_CANDIDATE' | 'NO_OUTLINE' | 'NO_SCALE' | 'NO_PITCH' | 'INVALID_OUTLINE';

export type ProposalBlocker = { code: ProposalBlockerCode; message: string };

export type ProposalInput = {
  analysis: AnalysisResult;
  candidateId: string;
  transform: AffineTransform | null;
  pitchMicrodeg: number | null;
  fall: Fall;
  /** A starting division; the operator can change it. */
  strategy?: DivideStrategy;
  /** Plan-frame origin in map metres. Defaults to the candidate's north-west corner. */
  origin?: { east: number; north: number };
  /** Where the imagery came from and what its licence allows. Null when the operator has not said. */
  imagery?: ImageryRecord | null;
};

export type ProposalResult = {
  outline: OutlinePoint[] | null;
  planes: PlaneDraft[];
  provenance: GeometryProvenance;
  warnings: string[];
  blockers: ProposalBlocker[];
};

const COVERAGE_TOLERANCE_MM2 = 5_000;

function findCandidate(analysis: AnalysisResult, candidateId: string): Candidate | null {
  return analysis.candidates.find((candidate) => candidate.id === candidateId) ?? null;
}

function pixelsToPlan(points: [number, number][], transform: AffineTransform, origin: { east: number; north: number }): OutlinePoint[] {
  return points.map(([x, y]) => {
    const map = pixelToMap(transform, { x, y });
    return {
      xMm: Math.round((map.east - origin.east) * 1000),
      // Northing increases north; the plan frame increases south, as the roof model does.
      yMm: Math.round((origin.north - map.north) * 1000),
    };
  });
}

function defaultOrigin(points: [number, number][], transform: AffineTransform): { east: number; north: number } {
  const mapped = points.map(([x, y]) => pixelToMap(transform, { x, y }));
  return {
    east: Math.min(...mapped.map((point) => point.east)),
    north: Math.max(...mapped.map((point) => point.north)),
  };
}

function asPixels(candidate: Candidate): [number, number][] | null {
  const outline = candidate.outline;
  if (!outline) return null;
  if (!Array.isArray(outline) || outline.length < 3) return null;
  return outline.filter(
    (point): point is [number, number] =>
      Array.isArray(point) && point.length === 2 && Number.isFinite(point[0]) && Number.isFinite(point[1]),
  );
}

function proposalProvenance(
  analysis: AnalysisResult,
  transform: AffineTransform | null,
  imagery: ImageryRecord | null,
): GeometryProvenance {
  const image = analysis.image;
  return {
    kind: 'aerial',
    imageRef: image?.source ?? null,
    imageWidthPx: image?.widthPx ?? null,
    imageHeightPx: image?.heightPx ?? null,
    groundSampleMmPerPx: transform ? image?.groundSampleMmPerPx ?? null : null,
    crsEpsg: image?.crsEpsg ?? null,
    georeferencing: transform ? 'declared_gsd' : 'none',
    controlPointResidualRm: null,
    aiModels: analysis.provenance.map((model) => ({ name: model.name, version: model.version })),
    capturedAt: imagery?.capturedAt ?? null,
    imagery,
    method: transform
      ? 'AI roof outline from calibrated imagery, corrected by the operator.'
      : 'AI roof outline in image space. No ground scale, so no measurement has been made.',
  };
}

export function proposeGeometry(input: ProposalInput): ProposalResult {
  const warnings: string[] = [];
  const blockers: ProposalBlocker[] = [];
  const provenance = proposalProvenance(input.analysis, input.transform, input.imagery ?? null);

  const candidate = findCandidate(input.analysis, input.candidateId);
  if (!candidate) {
    return {
      outline: null,
      planes: [],
      provenance,
      warnings,
      blockers: [{ code: 'NO_CANDIDATE', message: 'That roof is no longer part of the analysis. Run the analysis again.' }],
    };
  }

  const pixels = asPixels(candidate);
  if (!pixels) {
    return {
      outline: null,
      planes: [],
      provenance,
      warnings,
      blockers: [
        {
          code: 'NO_OUTLINE',
          message: 'The AI found a building but did not outline the roof. Trace the outline by hand, or run the analysis again.',
        },
      ],
    };
  }

  if (candidate.uncertain) {
    warnings.push('The AI marked this roof uncertain. Check the outline against the imagery before accepting it.');
  }
  if (input.analysis.status === 'PARTIAL') {
    warnings.push('The AI analysis was partial, so parts of the roof may be missing.');
  }

  if (!input.transform) {
    return {
      outline: null,
      planes: [],
      provenance,
      warnings,
      blockers: [
        {
          code: 'NO_SCALE',
          message:
            'This imagery has no ground scale, so the outline is an image-space proposal. Declare the ground sample distance or fit control points before measuring it.',
        },
      ],
    };
  }

  const origin = input.origin ?? defaultOrigin(pixels, input.transform);
  const outline = simplifyOutline(pixelsToPlan(pixels, input.transform, origin));
  if (!isSimpleOutline(outline) || outlineAreaMm2(outline) < 1) {
    return {
      outline: null,
      planes: [],
      provenance,
      warnings,
      blockers: [
        {
          code: 'INVALID_OUTLINE',
          message: 'The AI outline crosses itself or encloses no area, so it cannot be used as a roof.',
        },
      ],
    };
  }

  if (input.pitchMicrodeg === null) {
    blockers.push({
      code: 'NO_PITCH',
      message: 'Aerial imagery does not give roof pitch. Enter the pitch for each plane before the roof can be calculated.',
    });
    return { outline, planes: [], provenance, warnings, blockers };
  }

  // Prefer the service's own plane segmentation when it tiles the outline it proposed.
  const aiPlanes = planesFromAnalysis(input, outline, origin);
  if (aiPlanes) {
    return { outline, planes: aiPlanes, provenance, warnings, blockers };
  }
  if (input.analysis.planes.length > 0) {
    warnings.push("The AI's plane proposals did not cover this roof exactly, so they were not used. Divide the outline below.");
  }

  const strategy = input.strategy ?? 'skillion';
  let planes: PlaneDraft[];
  try {
    planes = divideOutline(outline, strategy, { pitchMicrodeg: input.pitchMicrodeg, fall: input.fall });
  } catch {
    planes = divideOutline(outline, 'skillion', { pitchMicrodeg: input.pitchMicrodeg, fall: input.fall });
    warnings.push(`The outline cannot be divided as a ${strategy}, so it is one plane until you split it.`);
  }
  if (candidate.uncertain) {
    planes = planes.map((plane) => ({ ...plane, uncertain: true }));
  }

  return { outline, planes, provenance, warnings, blockers };
}

function planesFromAnalysis(input: ProposalInput, outline: OutlinePoint[], origin: { east: number; north: number }): PlaneDraft[] | null {
  const transform = input.transform!;
  const proposals = input.analysis.planes.filter(
    (plane) => plane && typeof plane === 'object' && Array.isArray((plane as { outline?: unknown }).outline),
  ) as { id?: unknown; outline: [number, number][]; fall?: unknown; candidateId?: unknown }[];
  if (proposals.length === 0) return null;

  const relevant = proposals.filter(
    (plane) => plane.candidateId === undefined || plane.candidateId === input.candidateId,
  );
  if (relevant.length === 0) return null;

  const drafts: PlaneDraft[] = [];
  for (let index = 0; index < relevant.length; index += 1) {
    const proposal = relevant[index];
    const boundary = simplifyOutline(pixelsToPlan(proposal.outline, transform, origin));
    if (!isSimpleOutline(boundary) || outlineAreaMm2(boundary) < 1) return null;
    const fall =
      proposal.fall === 'north' || proposal.fall === 'south' || proposal.fall === 'east' || proposal.fall === 'west'
        ? proposal.fall
        : input.fall;
    drafts.push({
      id: `A${index + 1}`,
      boundary,
      pitchMicrodeg: input.pitchMicrodeg!,
      fall,
      source: 'AI',
      uncertain: true,
    });
  }

  const covered = drafts.reduce((sum, draft) => sum + planePlanAreaMm2(draft), 0);
  if (Math.abs(covered - outlineAreaMm2(outline)) > COVERAGE_TOLERANCE_MM2) return null;
  return drafts;
}
