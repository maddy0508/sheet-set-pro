import type { PlaneGeometry, ValidationIssue } from './types';
import {
  OutlineEditError,
  outlineAreaMm2,
  outlineBounds,
  isSimpleOutline,
  sharedEdgeBetween,
  simplifyOutline,
  splitOutline,
  type OutlineAxis,
  type OutlinePoint,
} from './outline';
import { slopeFromPlan, slopeLengthMm } from './geo';
import {
  OVERLAP_TOLERANCE_MM2,
  asRoofPlane,
  planRiseMm,
  polygonOverlapAreaMm2,
  segmentLengthMm,
  surfaceZ,
  type Fall,
  type PlanPoint,
  type RoofPlaneInput,
} from './roof3d';
import { formatAreaM2 } from './units';

/**
 * Roof planes: the surfaces a roof perimeter is made of.
 *
 * A perimeter alone cannot be priced. Water runs off each surface at its own pitch, so the
 * calculation needs the individual planes, their shared boundaries and their fall.
 *
 * The existing roof model describes a plane as a symmetric trapezoid on the plan: a full-width
 * eave, a parallel ridge that may be narrower and is centred, straight sides between them, and
 * a fall along one of the four axes. That is the vocabulary of the model the 2D plan, the 3D
 * view, the sheet layout and the material take-off already share, so planes here are expressed
 * in it rather than in a second geometry that would have to agree with it. A boundary the model
 * cannot describe is reported, never approximated.
 */

export type PlaneSource = 'AI' | 'DERIVED' | 'OPERATOR';

export type PlaneDraft = {
  id: string;
  /** Plan boundary, integer millimetres, closed ring. */
  boundary: OutlinePoint[];
  pitchMicrodeg: number;
  fall: Fall;
  source: PlaneSource;
  /** True when the imagery did not settle this plane and an operator must confirm it. */
  uncertain: boolean;
};

export type SharedBoundary = {
  planes: [string, string];
  from: OutlinePoint;
  to: OutlinePoint;
  lengthMm: number;
};

export type PlaneFeatureKind = 'ridge' | 'hip' | 'valley' | 'eave' | 'barge' | 'apron' | 'box_gutter';

export type PlaneFeature = {
  /** Stable within a revision: planes, and the edge's own endpoints. */
  key: string;
  kind: PlaneFeatureKind;
  planes: string[];
  from: OutlinePoint;
  to: OutlinePoint;
  lengthMm: number;
  source: 'DERIVED' | 'OPERATOR' | 'AI';
  uncertain: boolean;
};

export type DivideStrategy = 'skillion' | 'gable' | 'hip';

export type DivideOptions = {
  pitchMicrodeg: number;
  fall: Fall;
  /** Where the ridge sits on the fall axis. Defaults to the middle of the outline. */
  ridgeAtMm?: number;
  /** How far the hip ends run in from each end. Defaults to a 45 degree hip. */
  hipInsetMm?: number;
};

export type PlaneEditCode =
  | 'PLANE_NOT_FOUND'
  | 'PITCH_OUT_OF_RANGE'
  | 'HIP_REQUIRES_RECTANGLE'
  | 'SPLIT_EMPTY'
  | 'SPLIT_NOT_COMPATIBLE'
  | 'JOIN_NOT_COMPATIBLE'
  | 'JOIN_NOT_ADJACENT'
  | 'OUTLINE_INVALID';

export class PlaneEditError extends Error {
  readonly code: PlaneEditCode;

  constructor(code: PlaneEditCode, message: string) {
    super(message);
    this.name = 'PlaneEditError';
    this.code = code;
  }
}

const MIN_PITCH_MICRODEG = 0;
const MAX_PITCH_MICRODEG = 89_000_000;

function assertPitch(pitchMicrodeg: number): void {
  if (!Number.isInteger(pitchMicrodeg) || pitchMicrodeg < MIN_PITCH_MICRODEG || pitchMicrodeg > MAX_PITCH_MICRODEG) {
    throw new PlaneEditError('PITCH_OUT_OF_RANGE', 'A pitch must be a whole number of microdegrees between 0 and 89 degrees.');
  }
}

function requirePlane(planes: PlaneDraft[], id: string): PlaneDraft {
  const plane = planes.find((candidate) => candidate.id === id);
  if (!plane) throw new PlaneEditError('PLANE_NOT_FOUND', 'That plane is no longer part of this roof.');
  return plane;
}

function isVerticalFall(fall: Fall): boolean {
  return fall === 'north' || fall === 'south';
}

/**
 * The model's own reading of a boundary: is this a plane it can draw?
 *
 * Returns the plane geometry, or null with the reason in `describeGeometryGap`. Both are used:
 * the geometry feeds the engine, the reason is what the operator is told.
 */
export function planeGeometry(plane: PlaneDraft): PlaneGeometry | null {
  const boundary = plane.boundary;
  if (boundary.length < 3 || boundary.length > 4) return null;
  if (!isSimpleOutline(boundary)) return null;

  const bounds = outlineBounds(boundary);
  const vertical = isVerticalFall(plane.fall);
  const fallKey = vertical ? 'yMm' : 'xMm';
  const widthKey = vertical ? 'xMm' : 'yMm';
  const minFall = vertical ? bounds.minYMm : bounds.minXMm;
  const maxFall = vertical ? bounds.maxYMm : bounds.maxXMm;
  const minWidth = vertical ? bounds.minXMm : bounds.minYMm;
  const maxWidth = vertical ? bounds.maxXMm : bounds.maxYMm;

  const eaveAt = plane.fall === 'south' || plane.fall === 'east' ? maxFall : minFall;
  const ridgeAt = eaveAt === maxFall ? minFall : maxFall;

  const eavePoints = boundary.filter((point) => point[fallKey] === eaveAt);
  const ridgePoints = boundary.filter((point) => point[fallKey] === ridgeAt);
  if (eavePoints.length !== 2) return null;
  if (ridgePoints.length < 1 || ridgePoints.length > 2) return null;
  if (eavePoints.length + ridgePoints.length !== boundary.length) return null;

  const eaveLow = Math.min(...eavePoints.map((point) => point[widthKey]));
  const eaveHigh = Math.max(...eavePoints.map((point) => point[widthKey]));
  if (eaveLow !== minWidth || eaveHigh !== maxWidth) return null;

  const ridgeLow = Math.min(...ridgePoints.map((point) => point[widthKey]));
  const ridgeHigh = Math.max(...ridgePoints.map((point) => point[widthKey]));
  const insetLow = ridgeLow - minWidth;
  const insetHigh = maxWidth - ridgeHigh;
  if (Math.abs(insetLow - insetHigh) > 1) return null;

  const runMm = Math.abs(eaveAt - ridgeAt);
  if (runMm <= 0) return null;

  const widthMm = eaveHigh - eaveLow;
  const ridgeWidthMm = ridgePoints.length === 2 ? ridgeHigh - ridgeLow : 0;
  if (ridgeWidthMm > widthMm) return null;

  return {
    ref: plane.id,
    xMm: bounds.minXMm,
    yMm: bounds.minYMm,
    widthMm,
    lengthMm: slopeLengthMm(runMm, plane.pitchMicrodeg),
    pitchMicrodeg: plane.pitchMicrodeg,
    fall: plane.fall,
    ridgeWidthMm: ridgeWidthMm === widthMm ? null : ridgeWidthMm,
  };
}

/** Why the model cannot draw this boundary, in the operator's words. */
export function describeGeometryGap(plane: PlaneDraft): string {
  const boundary = plane.boundary;
  if (boundary.length < 3) return 'The plane has fewer than three corners.';
  if (!isSimpleOutline(boundary)) return 'The plane boundary crosses itself.';
  if (boundary.length > 4) {
    return 'The roof model holds four-corner planes (a rectangle, a trapezoid or a triangle) falling on one axis. Split this shape into those.';
  }
  const bounds = outlineBounds(boundary);
  const vertical = isVerticalFall(plane.fall);
  const fallKey = vertical ? 'yMm' : 'xMm';
  const widthKey = vertical ? 'xMm' : 'yMm';
  const minFall = vertical ? bounds.minYMm : bounds.minXMm;
  const maxFall = vertical ? bounds.maxYMm : bounds.maxXMm;
  const eaveAt = plane.fall === 'south' || plane.fall === 'east' ? maxFall : minFall;
  const eavePoints = boundary.filter((point) => point[fallKey] === eaveAt);
  if (eavePoints.length !== 2) {
    return 'The eave must be one straight edge at the low side of the plane, parallel to its ridge.';
  }
  const widthKeyMin = vertical ? bounds.minXMm : bounds.minYMm;
  const widthKeyMax = vertical ? bounds.maxXMm : bounds.maxYMm;
  const eaveLow = Math.min(...eavePoints.map((point) => point[widthKey]));
  const eaveHigh = Math.max(...eavePoints.map((point) => point[widthKey]));
  if (eaveLow !== widthKeyMin || eaveHigh !== widthKeyMax) {
    return 'The eave must run the full width of the plane, with the sides rising from its two ends.';
  }
  return 'The ridge must be parallel to the eave and centred on the plane.';
}

export function planePlanAreaMm2(plane: PlaneDraft): number {
  return outlineAreaMm2(plane.boundary);
}

/** Roof surface area: the plan area corrected for this plane's own pitch. */
export function planeSlopeAreaMm2(plane: PlaneDraft): number {
  return slopeFromPlan(planePlanAreaMm2(plane), plane.pitchMicrodeg).slopeAreaMm2;
}

export function planeSlopeLengthMm(plane: PlaneDraft): number {
  const bounds = outlineBounds(plane.boundary);
  const runMm = isVerticalFall(plane.fall) ? bounds.maxYMm - bounds.minYMm : bounds.maxXMm - bounds.minXMm;
  return slopeLengthMm(runMm, plane.pitchMicrodeg);
}

export function totalPlanAreaMm2(planes: PlaneDraft[]): number {
  return planes.reduce((sum, plane) => sum + planePlanAreaMm2(plane), 0);
}

export function totalSlopeAreaMm2(planes: PlaneDraft[]): number {
  return planes.reduce((sum, plane) => sum + planeSlopeAreaMm2(plane), 0);
}

function midpoint(from: OutlinePoint, to: OutlinePoint): OutlinePoint {
  return { xMm: Math.round((from.xMm + to.xMm) / 2), yMm: Math.round((from.yMm + to.yMm) / 2) };
}

function centroid(boundary: OutlinePoint[]): OutlinePoint {
  const sum = boundary.reduce((total, point) => ({ xMm: total.xMm + point.xMm, yMm: total.yMm + point.yMm }), {
    xMm: 0,
    yMm: 0,
  });
  return { xMm: Math.round(sum.xMm / boundary.length), yMm: Math.round(sum.yMm / boundary.length) };
}

export function sharedBoundaries(planes: PlaneDraft[]): SharedBoundary[] {
  const result: SharedBoundary[] = [];
  for (let i = 0; i < planes.length; i += 1) {
    for (let j = i + 1; j < planes.length; j += 1) {
      const shared = sharedEdgeBetween(planes[i].boundary, planes[j].boundary);
      if (!shared) continue;
      result.push({ planes: [planes[i].id, planes[j].id], from: shared.from, to: shared.to, lengthMm: shared.lengthMm });
    }
  }
  return result;
}

function mirrorBoundary(boundary: OutlinePoint[], fall: Fall): OutlinePoint[] {
  const bounds = outlineBounds(boundary);
  if (isVerticalFall(fall)) {
    const sum = bounds.minYMm + bounds.maxYMm;
    return boundary.map((point) => ({ xMm: point.xMm, yMm: sum - point.yMm }));
  }
  const sum = bounds.minXMm + bounds.maxXMm;
  return boundary.map((point) => ({ xMm: sum - point.xMm, yMm: point.yMm }));
}

/** Put the boundary the way this fall direction reads: eave at the low side, ridge opposite. */
function orientBoundary(boundary: OutlinePoint[], fall: Fall): OutlinePoint[] {
  const candidate: PlaneDraft = { id: 'orientation-check', boundary, pitchMicrodeg: 0, fall, source: 'DERIVED', uncertain: false };
  if (planeGeometry(candidate) !== null) return boundary;
  const mirrored = mirrorBoundary(boundary, fall);
  if (planeGeometry({ ...candidate, boundary: mirrored }) !== null) return mirrored;
  return boundary;
}

/** The pitch that reaches a given rise over a given run, in microdegrees. */
function pitchForRise(runMm: number, riseMm: number): number {
  if (runMm <= 0) return MAX_PITCH_MICRODEG;
  const pitch = Math.round((Math.atan2(riseMm, runMm) * 180 * 1_000_000) / Math.PI);
  return Math.max(MIN_PITCH_MICRODEG, Math.min(MAX_PITCH_MICRODEG, pitch));
}

function oppositeFall(fall: Fall): Fall {
  switch (fall) {
    case 'north':
      return 'south';
    case 'south':
      return 'north';
    case 'east':
      return 'west';
    case 'west':
      return 'east';
  }
}

function boundsAreaMm2(boundary: OutlinePoint[]): number {
  const bounds = outlineBounds(boundary);
  return (bounds.maxXMm - bounds.minXMm) * (bounds.maxYMm - bounds.minYMm);
}

function isRectangle(boundary: OutlinePoint[]): boolean {
  return boundary.length === 4 && boundsAreaMm2(boundary) === outlineAreaMm2(boundary);
}

/**
 * Divide an outline into planes.
 *
 * Three shapes cover most Australian roofs: a skillion (one plane), a gable (two planes meeting
 * at a ridge) and a hip (two trapezoids and two hip ends). Anything more involved is built by
 * splitting, which is how a hip-and-valley roof is assembled without the tool guessing.
 */
export function divideOutline(outline: OutlinePoint[], strategy: DivideStrategy, options: DivideOptions): PlaneDraft[] {
  assertPitch(options.pitchMicrodeg);
  if (!isSimpleOutline(outline) || outlineAreaMm2(outline) < 1) {
    throw new PlaneEditError('OUTLINE_INVALID', 'The outline must be a simple closed shape with area before it can be divided.');
  }

  const boundary = simplifyOutline(outline);
  const bounds = outlineBounds(boundary);

  if (strategy === 'skillion') {
    return [
      {
        id: 'P1',
        boundary: orientBoundary(boundary, options.fall),
        pitchMicrodeg: options.pitchMicrodeg,
        fall: options.fall,
        source: 'DERIVED',
        uncertain: false,
      },
    ];
  }

  if (strategy === 'gable') {
    const vertical = isVerticalFall(options.fall);
    const atMm = options.ridgeAtMm ?? (vertical ? Math.round((bounds.minYMm + bounds.maxYMm) / 2) : Math.round((bounds.minXMm + bounds.maxXMm) / 2));
    let halves: { first: OutlinePoint[]; second: OutlinePoint[] };
    try {
      halves = splitOutline(boundary, vertical ? 'horizontal' : 'vertical', atMm);
    } catch (error) {
      throw new PlaneEditError('SPLIT_EMPTY', error instanceof OutlineEditError ? error.message : 'That ridge line does not divide the outline.');
    }
    // The half the water runs towards keeps the fall; the other half faces back the other way.
    const nearHalf = pickHalfTowardFall(halves, options.fall);
    const farHalf = nearHalf === halves.first ? halves.second : halves.first;
    return [
      {
        id: 'P1',
        boundary: orientBoundary(nearHalf, options.fall),
        pitchMicrodeg: options.pitchMicrodeg,
        fall: options.fall,
        source: 'DERIVED',
        uncertain: false,
      },
      {
        id: 'P2',
        boundary: orientBoundary(farHalf, oppositeFall(options.fall)),
        pitchMicrodeg: options.pitchMicrodeg,
        fall: oppositeFall(options.fall),
        source: 'DERIVED',
        uncertain: false,
      },
    ];
  }

  if (!isRectangle(boundary)) {
    throw new PlaneEditError(
      'HIP_REQUIRES_RECTANGLE',
      'A hipped roof divides a rectangular outline. For another shape, divide it into gable or skillion sections and split from there.',
    );
  }

  const runMm = Math.round((bounds.maxYMm - bounds.minYMm) / 2);
  // A hip end that runs the same distance as the main planes reaches the ridge at the same
  // height and pitch, which is the ordinary 45 degree hip. A shorter hip end needs a steeper
  // pitch to reach the same ridge, so the pitches are solved from the ridge rise, not assumed.
  const inset = options.hipInsetMm ?? runMm;
  const ridgeY = options.ridgeAtMm ?? Math.round((bounds.minYMm + bounds.maxYMm) / 2);
  if (inset < 0 || ridgeY <= bounds.minYMm || ridgeY >= bounds.maxYMm) {
    throw new PlaneEditError('HIP_REQUIRES_RECTANGLE', 'The ridge and the hip ends must sit inside the outline.');
  }
  const ridgeLow = bounds.minXMm + inset;
  const ridgeHigh = bounds.maxXMm - inset;
  if (ridgeHigh - ridgeLow < 0) {
    throw new PlaneEditError('HIP_REQUIRES_RECTANGLE', 'The hip ends meet before a ridge is left between them.');
  }

  const south: OutlinePoint[] = [
    { xMm: ridgeLow, yMm: ridgeY },
    { xMm: ridgeHigh, yMm: ridgeY },
    { xMm: bounds.maxXMm, yMm: bounds.maxYMm },
    { xMm: bounds.minXMm, yMm: bounds.maxYMm },
  ];
  const north: OutlinePoint[] = [
    { xMm: ridgeLow, yMm: ridgeY },
    { xMm: ridgeHigh, yMm: ridgeY },
    { xMm: bounds.maxXMm, yMm: bounds.minYMm },
    { xMm: bounds.minXMm, yMm: bounds.minYMm },
  ];
  const east: OutlinePoint[] = [
    { xMm: ridgeHigh, yMm: ridgeY },
    { xMm: bounds.maxXMm, yMm: bounds.maxYMm },
    { xMm: bounds.maxXMm, yMm: bounds.minYMm },
  ];
  const west: OutlinePoint[] = [
    { xMm: ridgeLow, yMm: ridgeY },
    { xMm: bounds.minXMm, yMm: bounds.maxYMm },
    { xMm: bounds.minXMm, yMm: bounds.minYMm },
  ];

  const riseMm = planRiseMm(slopeLengthMm(runMm, options.pitchMicrodeg), options.pitchMicrodeg);
  const endPitch = pitchForRise(inset, riseMm);

  return [
    { id: 'P1', boundary: south, pitchMicrodeg: options.pitchMicrodeg, fall: 'south', source: 'DERIVED', uncertain: false },
    { id: 'P2', boundary: north, pitchMicrodeg: options.pitchMicrodeg, fall: 'north', source: 'DERIVED', uncertain: false },
    { id: 'P3', boundary: east, pitchMicrodeg: endPitch, fall: 'east', source: 'DERIVED', uncertain: false },
    { id: 'P4', boundary: west, pitchMicrodeg: endPitch, fall: 'west', source: 'DERIVED', uncertain: false },
  ];
}

function pickHalfTowardFall(halves: { first: OutlinePoint[]; second: OutlinePoint[] }, fall: Fall): OutlinePoint[] {
  const firstBounds = outlineBounds(halves.first);
  const secondBounds = outlineBounds(halves.second);
  switch (fall) {
    case 'south':
      return firstBounds.minYMm < secondBounds.minYMm ? halves.second : halves.first;
    case 'north':
      return firstBounds.maxYMm > secondBounds.maxYMm ? halves.second : halves.first;
    case 'east':
      return firstBounds.minXMm < secondBounds.minXMm ? halves.second : halves.first;
    case 'west':
      return firstBounds.maxXMm > secondBounds.maxXMm ? halves.second : halves.first;
  }
}

/**
 * Split one plane in two.
 *
 * A cut across the fall makes two planes that meet at a ridge (or a valley, both falling
 * towards the cut). A cut along the fall divides the plane into two panels that stay coplanar,
 * which is how a wide plane is broken up for handling.
 */
export function splitPlane(
  planes: PlaneDraft[],
  planeId: string,
  axis: OutlineAxis,
  atMm: number,
  options: { shared?: 'ridge' | 'valley' } = {},
): PlaneDraft[] {
  const plane = requirePlane(planes, planeId);
  let halves: { first: OutlinePoint[]; second: OutlinePoint[] };
  try {
    halves = splitOutline(plane.boundary, axis, atMm);
  } catch (error) {
    throw new PlaneEditError('SPLIT_EMPTY', error instanceof OutlineEditError ? error.message : 'That cut does not divide the plane.');
  }

  const acrossFall = isVerticalFall(plane.fall) ? axis === 'horizontal' : axis === 'vertical';
  if (!acrossFall) {
    // A cut along the fall leaves two coplanar panels falling the same way.
    return buildSplit(planes, plane, orderByAxis(halves, axis), { first: plane.fall, second: plane.fall });
  }

  const toward = pickHalfTowardFall(halves, plane.fall);
  const ordered = toward === halves.first ? halves : { first: halves.second, second: halves.first };
  if ((options.shared ?? 'ridge') === 'ridge') {
    // A ridge: the half the water runs to keeps the fall, the far half faces back the other way.
    return buildSplit(planes, plane, ordered, { first: plane.fall, second: oppositeFall(plane.fall) });
  }
  // A valley: both halves fall towards the cut line.
  return buildSplit(planes, plane, ordered, { first: oppositeFall(plane.fall), second: plane.fall });
}

function orderByAxis(halves: { first: OutlinePoint[]; second: OutlinePoint[] }, axis: OutlineAxis): { first: OutlinePoint[]; second: OutlinePoint[] } {
  const key: 'minYMm' | 'minXMm' = axis === 'horizontal' ? 'minYMm' : 'minXMm';
  const firstBounds = outlineBounds(halves.first);
  const secondBounds = outlineBounds(halves.second);
  return firstBounds[key] <= secondBounds[key] ? halves : { first: halves.second, second: halves.first };
}

function buildSplit(
  planes: PlaneDraft[],
  plane: PlaneDraft,
  halves: { first: OutlinePoint[]; second: OutlinePoint[] },
  falls: { first: Fall; second: Fall },
): PlaneDraft[] {
  const first: PlaneDraft = {
    ...plane,
    id: `${plane.id}a`,
    boundary: orientBoundary(halves.first, falls.first),
    fall: falls.first,
    source: 'OPERATOR',
  };
  const second: PlaneDraft = {
    ...plane,
    id: `${plane.id}b`,
    boundary: orientBoundary(halves.second, falls.second),
    fall: falls.second,
    source: 'OPERATOR',
  };
  for (const part of [first, second]) {
    if (planeGeometry(part) === null) {
      throw new PlaneEditError(
        'SPLIT_NOT_COMPATIBLE',
        `The ${part.id} half is not a shape the roof model can draw: ${describeGeometryGap(part)}`,
      );
    }
  }
  return [...planes.filter((candidate) => candidate.id !== plane.id), first, second];
}

/** Join two adjacent planes that are coplanar: same pitch and same fall. */
export function joinPlanes(planes: PlaneDraft[], firstId: string, secondId: string): PlaneDraft[] {
  const first = requirePlane(planes, firstId);
  const second = requirePlane(planes, secondId);
  if (first.pitchMicrodeg !== second.pitchMicrodeg || first.fall !== second.fall) {
    throw new PlaneEditError(
      'JOIN_NOT_COMPATIBLE',
      'Only planes at the same pitch, falling the same way, can become one plane. Correct the pitch and fall first.',
    );
  }
  const shared = sharedEdgeBetween(first.boundary, second.boundary);
  if (!shared) {
    throw new PlaneEditError('JOIN_NOT_ADJACENT', 'Those planes do not share a boundary, so they cannot be joined.');
  }
  const union = unionOfAdjacent(first.boundary, second.boundary);
  const merged: PlaneDraft = { ...first, boundary: union, source: 'OPERATOR', uncertain: first.uncertain && second.uncertain };
  if (planeGeometry(merged) === null) {
    throw new PlaneEditError(
      'JOIN_NOT_COMPATIBLE',
      `The joined plane is not a shape the roof model can draw: ${describeGeometryGap(merged)}`,
    );
  }
  return [...planes.filter((plane) => plane.id !== second.id).map((plane) => (plane.id === first.id ? merged : plane))];
}

function unionOfAdjacent(first: OutlinePoint[], second: OutlinePoint[]): OutlinePoint[] {
  const shared = sharedEdgeBetween(first, second);
  if (!shared) throw new PlaneEditError('JOIN_NOT_ADJACENT', 'Those planes do not share a boundary.');
  const ring = traceUnion(first, second);
  if (ring === null) {
    throw new PlaneEditError('JOIN_NOT_COMPATIBLE', 'Those planes overlap or only touch at a point.');
  }
  const cleaned = simplifyOutline(ring);
  if (!isSimpleOutline(cleaned) || outlineAreaMm2(cleaned) < 1) {
    throw new PlaneEditError('JOIN_NOT_COMPATIBLE', 'Those planes overlap or do not fit together as one plane.');
  }
  return cleaned;
}

/** Walk both rings so the shared boundary is traversed once, in opposite directions. */
function traceUnion(first: OutlinePoint[], second: OutlinePoint[]): OutlinePoint[] | null {
  const shared = sharedEdgeBetween(first, second);
  if (!shared) return null;
  const firstExit = first[(shared.firstEdgeIndex + 1) % first.length];
  const firstEntry = first[shared.firstEdgeIndex];
  const secondExit = second[(shared.secondEdgeIndex + 1) % second.length];
  const secondEntry = second[shared.secondEdgeIndex];

  const same = (a: OutlinePoint, b: OutlinePoint) => a.xMm === b.xMm && a.yMm === b.yMm;
  if (same(firstExit, secondExit) && same(firstEntry, secondEntry)) {
    // Both rings run the same way; reverse the second so the shared edge opposes.
    const flipped = [...second].reverse();
    const index = flipped.findIndex((point) => same(point, firstExit));
    if (index < 0) return null;
    return [...rotate(first, shared.firstEdgeIndex + 1), ...rotate(flipped, index + 1)];
  }
  if (same(firstExit, secondEntry) && same(firstEntry, secondExit)) {
    return [...rotate(first, shared.firstEdgeIndex + 1), ...rotate(second, shared.secondEdgeIndex + 1)];
  }
  return null;
}

function rotate(points: OutlinePoint[], start: number): OutlinePoint[] {
  const at = start % points.length;
  return [...points.slice(at), ...points.slice(0, at)];
}

export function setPlanePitch(planes: PlaneDraft[], id: string, pitchMicrodeg: number): PlaneDraft[] {
  assertPitch(pitchMicrodeg);
  requirePlane(planes, id);
  return planes.map((plane) => (plane.id === id ? { ...plane, pitchMicrodeg, source: 'OPERATOR' } : plane));
}

export function setPlaneFall(planes: PlaneDraft[], id: string, fall: Fall): PlaneDraft[] {
  const plane = requirePlane(planes, id);
  if (plane.fall === fall) return planes;
  const boundary = orientBoundary(plane.boundary, fall);
  const next: PlaneDraft = { ...plane, boundary, fall, source: 'OPERATOR' };
  if (planeGeometry(next) === null) {
    throw new PlaneEditError(
      'SPLIT_NOT_COMPATIBLE',
      `Falling ${fall} does not fit this boundary: ${describeGeometryGap(next)}`,
    );
  }
  return planes.map((candidate) => (candidate.id === id ? next : candidate));
}

export function removePlane(planes: PlaneDraft[], id: string): PlaneDraft[] {
  requirePlane(planes, id);
  return planes.filter((plane) => plane.id !== id);
}

/**
 * Classify every boundary of the roof: shared edges become ridges, hips or valleys from where
 * the surfaces actually sit, and the outer edges of each plane become eaves, rakes or aprons.
 *
 * A rake is only a barge when it faces open air, and the imagery does not say that. Everything
 * the geometry cannot settle is flagged uncertain, so no flashing quantity is raised from it
 * without an operator confirming the edge.
 */
export function planeFeatures(planes: PlaneDraft[]): PlaneFeature[] {
  const features: PlaneFeature[] = [];
  const shared = sharedBoundaries(planes);

  for (const boundary of shared) {
    const [firstId, secondId] = boundary.planes;
    const first = planes.find((plane) => plane.id === firstId)!;
    const second = planes.find((plane) => plane.id === secondId)!;
    const kind = classifySharedEdge(first, second, boundary.from, boundary.to);
    features.push({
      key: featureKey([firstId, secondId], boundary.from, boundary.to),
      kind,
      planes: [firstId, secondId],
      from: boundary.from,
      to: boundary.to,
      lengthMm: boundary.lengthMm,
      source: 'DERIVED',
      uncertain: kind === 'apron',
    });
  }

  for (const plane of planes) {
    for (let index = 0; index < plane.boundary.length; index += 1) {
      const from = plane.boundary[index];
      const to = plane.boundary[(index + 1) % plane.boundary.length];
      const isShared = shared.some(
        (edge) =>
          edge.planes.includes(plane.id) &&
          collinearOverlap(edge.from, edge.to, from, to) &&
          edge.lengthMm + 2 >= segmentLengthMm(from, to) - 2,
      );
      if (isShared) continue;
      const role = exteriorEdgeRole(plane, from, to);
      features.push({
        key: featureKey([plane.id], from, to),
        kind: role.kind,
        planes: [plane.id],
        from,
        to,
        lengthMm: segmentLengthMm(from, to),
        source: 'DERIVED',
        uncertain: role.uncertain,
      });
    }
  }

  return features;
}

function featureKey(planes: string[], from: OutlinePoint, to: OutlinePoint): string {
  const edge = [`${from.xMm},${from.yMm}`, `${to.xMm},${to.yMm}`].sort();
  return `${planes.slice().sort().join('+')}|${edge.join('|')}`;
}

function collinearOverlap(aFrom: OutlinePoint, aTo: OutlinePoint, bFrom: OutlinePoint, bTo: OutlinePoint): boolean {
  const cross = (p: OutlinePoint, q: OutlinePoint, r: OutlinePoint) =>
    (q.xMm - p.xMm) * (r.yMm - p.yMm) - (q.yMm - p.yMm) * (r.xMm - p.xMm);
  return cross(aFrom, aTo, bFrom) === 0 && cross(aFrom, aTo, bTo) === 0;
}

function axisAligned(from: OutlinePoint, to: OutlinePoint): boolean {
  return from.xMm === to.xMm || from.yMm === to.yMm;
}

function classifySharedEdge(first: PlaneDraft, second: PlaneDraft, from: OutlinePoint, to: OutlinePoint): PlaneFeatureKind {
  const firstGeometry = planeGeometry(first);
  const secondGeometry = planeGeometry(second);
  if (!firstGeometry || !secondGeometry) return 'apron';
  const firstRoof = asRoofPlane(firstGeometry);
  const secondRoof = asRoofPlane(secondGeometry);

  const edgeMid = midpoint(from, to);
  const firstEdgeZ = surfaceZ(firstRoof, edgeMid.xMm, edgeMid.yMm);
  const secondEdgeZ = surfaceZ(secondRoof, edgeMid.xMm, edgeMid.yMm);
  if (Math.abs(firstEdgeZ - secondEdgeZ) > 1) return 'apron';

  // Probe square into each plane, not towards its centroid: on a hip the centroid lies along
  // the ridge line, so a centroid-ward probe would sample the same height and read no slope.
  const dx = to.xMm - from.xMm;
  const dy = to.yMm - from.yMm;
  const normalLength = Math.max(1, Math.hypot(dx, dy));
  const normal = { xMm: -dy / normalLength, yMm: dx / normalLength };
  const probe = (plane: PlaneDraft, roof: RoofPlaneInput): number => {
    const centre = centroid(plane.boundary);
    const towards =
      Math.sign(normal.xMm * (centre.xMm - edgeMid.xMm) + normal.yMm * (centre.yMm - edgeMid.yMm)) || 1;
    const step = 100;
    const xMm = Math.round(edgeMid.xMm + normal.xMm * towards * step);
    const yMm = Math.round(edgeMid.yMm + normal.yMm * towards * step);
    return surfaceZ(roof, xMm, yMm) - firstEdgeZ;
  };

  const firstDelta = probe(first, firstRoof);
  const secondDelta = probe(second, secondRoof);

  if (firstDelta < -1 && secondDelta < -1) return axisAligned(from, to) ? 'ridge' : 'hip';
  if (firstDelta > 1 && secondDelta > 1) return 'valley';
  return 'apron';
}

function exteriorEdgeRole(plane: PlaneDraft, from: OutlinePoint, to: OutlinePoint): { kind: PlaneFeatureKind; uncertain: boolean } {
  const vertical = isVerticalFall(plane.fall);
  const alongFall = vertical ? from.xMm === to.xMm : from.yMm === to.yMm;
  if (alongFall) {
    return { kind: 'barge', uncertain: true };
  }
  const bounds = outlineBounds(plane.boundary);
  const coordinate = vertical ? (from.yMm + to.yMm) / 2 : (from.xMm + to.xMm) / 2;
  const lowEnd = vertical ? bounds.minYMm : bounds.minXMm;
  const highEnd = vertical ? bounds.maxYMm : bounds.maxXMm;
  const eaveAt = plane.fall === 'south' || plane.fall === 'east' ? highEnd : lowEnd;
  if (Math.abs(coordinate - eaveAt) < 1) return { kind: 'eave', uncertain: false };
  return { kind: 'apron', uncertain: true };
}

/** Apply the operator's corrections to the derived classification. */
export function applyFeatureOverrides(
  features: PlaneFeature[],
  overrides: { key: string; kind: PlaneFeatureKind }[],
): PlaneFeature[] {
  if (overrides.length === 0) return features;
  const byKey = new Map(overrides.map((override) => [override.key, override.kind]));
  return features.map((feature) => {
    const kind = byKey.get(feature.key);
    if (!kind || kind === feature.kind) return feature;
    return { ...feature, kind, source: 'OPERATOR', uncertain: false };
  });
}

/**
 * What stops this roof being drawn and calculated.
 *
 * Coverage is measured, not assumed: a plane that runs outside the outline, or an area no
 * plane covers, is a capture error that would otherwise be silently missing from the quote.
 */
export function validatePlanes(outline: OutlinePoint[], planes: PlaneDraft[]): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (planes.length === 0) {
    issues.push({
      ruleId: 'PLN-007',
      severity: 'blocking',
      message: 'The roof has no planes yet. Divide the outline into planes before accepting it.',
    });
    return issues;
  }

  const seen = new Set<string>();
  for (const plane of planes) {
    if (seen.has(plane.id)) {
      issues.push({
        ruleId: 'PLN-009',
        severity: 'blocking',
        message: `Two planes share the identifier ${plane.id}.`,
        subjectRef: plane.id,
      });
    }
    seen.add(plane.id);

    if (!isSimpleOutline(plane.boundary) || outlineAreaMm2(plane.boundary) < 1) {
      issues.push({
        ruleId: 'PLN-002',
        severity: 'blocking',
        message: `Plane ${plane.id} does not enclose a usable shape.`,
        subjectRef: plane.id,
      });
      continue;
    }
    if (plane.pitchMicrodeg < MIN_PITCH_MICRODEG || plane.pitchMicrodeg > MAX_PITCH_MICRODEG) {
      issues.push({
        ruleId: 'PLN-006',
        severity: 'blocking',
        message: `Plane ${plane.id} has a pitch outside 0 to 89 degrees.`,
        subjectRef: plane.id,
      });
    }
    if (planeGeometry(plane) === null) {
      issues.push({
        ruleId: 'PLN-001',
        severity: 'blocking',
        message: `Plane ${plane.id} is not a shape the roof model can draw: ${describeGeometryGap(plane)}`,
        subjectRef: plane.id,
      });
    }
  }

  for (let i = 0; i < planes.length; i += 1) {
    for (let j = i + 1; j < planes.length; j += 1) {
      const overlap = polygonOverlapAreaMm2(planes[i].boundary, planes[j].boundary);
      if (overlap > OVERLAP_TOLERANCE_MM2) {
        issues.push({
          ruleId: 'PLN-003',
          severity: 'blocking',
          message: `Planes ${planes[i].id} and ${planes[j].id} cover the same ${formatAreaM2(overlap)}. Correct their boundaries so the roof is counted once.`,
          subjectRef: planes[i].id,
        });
      }
    }
  }

  const outlineArea = outlineAreaMm2(outline);
  let covered = 0;
  for (const plane of planes) {
    const intersection = polygonOverlapAreaMm2(plane.boundary, outline);
    const planeArea = outlineAreaMm2(plane.boundary);
    covered += intersection;
    if (planeArea - intersection > OVERLAP_TOLERANCE_MM2) {
      issues.push({
        ruleId: 'PLN-005',
        severity: 'blocking',
        message: `Plane ${plane.id} runs ${formatAreaM2(planeArea - intersection)} outside the roof outline.`,
        subjectRef: plane.id,
      });
    }
  }
  const uncovered = outlineArea - covered;
  if (uncovered > OVERLAP_TOLERANCE_MM2) {
    issues.push({
      ruleId: 'PLN-004',
      severity: 'blocking',
      message: `${formatAreaM2(uncovered)} of the outline is not covered by a plane. Add or extend a plane, or correct the outline.`,
    });
  }

  return issues;
}

export type GeometryReadiness = {
  state: 'READY' | 'BLOCKED';
  blocking: string[];
  warnings: string[];
};

export function geometryReadiness(outline: OutlinePoint[], planes: PlaneDraft[]): GeometryReadiness {
  const blocking: string[] = [];
  const warnings: string[] = [];

  if (!isSimpleOutline(outline) || outlineAreaMm2(outline) < 1) {
    blocking.push('The roof outline is not a valid closed shape.');
  }

  for (const issue of validatePlanes(outline, planes)) {
    if (issue.severity === 'blocking') blocking.push(issue.message);
    else if (issue.severity === 'warning') warnings.push(issue.message);
  }

  return { state: blocking.length === 0 ? 'READY' : 'BLOCKED', blocking, warnings };
}

/** The plan corner list of a plane as the roof model draws it, for the 2D and 3D views. */
export function planePlanShape(plane: PlaneDraft): PlanPoint[] {
  return plane.boundary;
}
