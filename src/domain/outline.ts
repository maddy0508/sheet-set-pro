import { polygonAreaMm2, polygonPerimeterMm, segmentLengthMm, type PlanPoint } from './roof3d';
import type { ValidationSeverity } from './types';

/**
 * The editable roof perimeter.
 *
 * An outline is a closed polygon of integer millimetres in the job's plan frame: +x east,
 * +y south, matching the frame the roof model, the 2D plan and the calculations already use.
 * Every operation here is pure and total: it either returns a new outline or throws an
 * `OutlineEditError` that names why the edit was refused. Nothing is repaired silently — a
 * vertex is never deleted because it happened to make a polygon invalid.
 */

export type OutlinePoint = PlanPoint;

export type OutlineAxis = 'horizontal' | 'vertical';

export type OutlineIssue = {
  ruleId: string;
  severity: ValidationSeverity;
  message: string;
  vertexIndex?: number;
};

export type OutlineReport = {
  areaMm2: number;
  perimeterMm: number;
  issues: OutlineIssue[];
  isSimple: boolean;
  isValid: boolean;
};

export type OutlineEditCode =
  | 'INDEX_OUT_OF_RANGE'
  | 'NOT_ON_EDGE'
  | 'TOO_FEW_VERTICES'
  | 'SELF_INTERSECTION'
  | 'ZERO_AREA'
  | 'SPLIT_EMPTY'
  | 'SPLIT_NOT_SIMPLE'
  | 'NOT_SHARED_EDGE'
  | 'JOIN_NOT_SIMPLE';

export class OutlineEditError extends Error {
  readonly code: OutlineEditCode;

  constructor(code: OutlineEditCode, message: string) {
    super(message);
    this.name = 'OutlineEditError';
    this.code = code;
  }
}

const POINT_TOLERANCE_MM = 1;

function roundPoint(point: OutlinePoint): OutlinePoint {
  return { xMm: Math.round(point.xMm), yMm: Math.round(point.yMm) };
}

function samePoint(a: OutlinePoint, b: OutlinePoint): boolean {
  return Math.abs(a.xMm - b.xMm) <= POINT_TOLERANCE_MM && Math.abs(a.yMm - b.yMm) <= POINT_TOLERANCE_MM;
}

function cross(a: OutlinePoint, b: OutlinePoint, c: OutlinePoint): number {
  return (b.xMm - a.xMm) * (c.yMm - a.yMm) - (b.yMm - a.yMm) * (c.xMm - a.xMm);
}

function onSegment(a: OutlinePoint, b: OutlinePoint, point: OutlinePoint): boolean {
  if (cross(a, b, point) !== 0) return false;
  return (
    point.xMm >= Math.min(a.xMm, b.xMm) &&
    point.xMm <= Math.max(a.xMm, b.xMm) &&
    point.yMm >= Math.min(a.yMm, b.yMm) &&
    point.yMm <= Math.max(a.yMm, b.yMm)
  );
}

function segmentsCross(a1: OutlinePoint, a2: OutlinePoint, b1: OutlinePoint, b2: OutlinePoint): boolean {
  const d1 = cross(b1, b2, a1);
  const d2 = cross(b1, b2, a2);
  const d3 = cross(a1, a2, b1);
  const d4 = cross(a1, a2, b2);
  const proper = d1 > 0 !== d2 > 0 && d3 > 0 !== d4 > 0;
  if (proper) return true;
  // Touching counts: a vertex resting on another edge is a self-intersection for a roof.
  if (d1 === 0 && onSegment(b1, b2, a1)) return true;
  if (d2 === 0 && onSegment(b1, b2, a2)) return true;
  if (d3 === 0 && onSegment(a1, a2, b1)) return true;
  if (d4 === 0 && onSegment(a1, a2, b2)) return true;
  return false;
}

/** True when no two non-adjacent edges touch. */
export function isSimpleOutline(points: OutlinePoint[]): boolean {
  const count = points.length;
  if (count < 3) return false;
  for (let i = 0; i < count; i += 1) {
    const a1 = points[i];
    const a2 = points[(i + 1) % count];
    for (let j = i + 1; j < count; j += 1) {
      if (j === i) continue;
      const b1 = points[j];
      const b2 = points[(j + 1) % count];
      // Adjacent edges share a vertex by construction.
      const adjacent = j === i || (i === 0 && j === count - 1) || j === i + 1;
      if (adjacent) continue;
      if (segmentsCross(a1, a2, b1, b2)) return false;
    }
  }
  return true;
}

export function outlineAreaMm2(points: OutlinePoint[]): number {
  if (points.length < 3) return 0;
  return polygonAreaMm2(points);
}

export function outlinePerimeterMm(points: OutlinePoint[]): number {
  if (points.length < 2) return 0;
  return polygonPerimeterMm(points);
}

export function outlineBounds(points: OutlinePoint[]): { minXMm: number; minYMm: number; maxXMm: number; maxYMm: number } {
  if (points.length === 0) return { minXMm: 0, minYMm: 0, maxXMm: 0, maxYMm: 0 };
  let minXMm = points[0].xMm;
  let maxXMm = points[0].xMm;
  let minYMm = points[0].yMm;
  let maxYMm = points[0].yMm;
  for (const point of points) {
    minXMm = Math.min(minXMm, point.xMm);
    maxXMm = Math.max(maxXMm, point.xMm);
    minYMm = Math.min(minYMm, point.yMm);
    maxYMm = Math.max(maxYMm, point.yMm);
  }
  return { minXMm, minYMm, maxXMm, maxYMm };
}

export function validateOutline(points: OutlinePoint[]): OutlineReport {
  const issues: OutlineIssue[] = [];

  if (points.length < 3) {
    issues.push({
      ruleId: 'OUT-001',
      severity: 'blocking',
      message: 'A roof outline needs at least three corners.',
    });
  }

  for (let index = 0; index < points.length; index += 1) {
    const next = points[(index + 1) % points.length];
    if (points.length > 1 && samePoint(points[index], next)) {
      issues.push({
        ruleId: 'OUT-002',
        severity: 'blocking',
        message: `Corners ${index + 1} and ${((index + 1) % points.length) + 1} are the same point.`,
        vertexIndex: index,
      });
    }
  }

  const simple = points.length >= 3 && isSimpleOutline(points);
  if (points.length >= 3 && !simple) {
    issues.push({
      ruleId: 'OUT-003',
      severity: 'blocking',
      message: 'The outline crosses itself. Move or remove the corner that crosses another edge.',
    });
  }

  const areaMm2 = outlineAreaMm2(points);
  if (points.length >= 3 && areaMm2 < 1) {
    issues.push({
      ruleId: 'OUT-004',
      severity: 'blocking',
      message: 'The outline encloses no area.',
    });
  }

  for (let index = 0; index < points.length; index += 1) {
    const previous = points[(index + points.length - 1) % points.length];
    const current = points[index];
    const next = points[(index + 1) % points.length];
    if (points.length > 3 && cross(previous, current, next) === 0 && onSegment(previous, next, current)) {
      issues.push({
        ruleId: 'OUT-005',
        severity: 'warning',
        message: `Corner ${index + 1} sits on a straight edge; it is not a corner of the roof.`,
        vertexIndex: index,
      });
    }
  }

  const isValid = !issues.some((issue) => issue.severity === 'blocking');
  return {
    areaMm2,
    perimeterMm: outlinePerimeterMm(points),
    issues,
    isSimple: simple,
    isValid,
  };
}

/** Drop repeated points and corners that sit on a straight edge, keeping the shape identical. */
export function simplifyOutline(points: OutlinePoint[]): OutlinePoint[] {
  const cleaned: OutlinePoint[] = [];
  for (const point of points) {
    const rounded = roundPoint(point);
    if (cleaned.length > 0 && samePoint(cleaned[cleaned.length - 1], rounded)) continue;
    cleaned.push(rounded);
  }
  if (cleaned.length > 1 && samePoint(cleaned[0], cleaned[cleaned.length - 1])) cleaned.pop();

  let result = cleaned;
  for (let pass = 0; pass < 4 && result.length > 3; pass += 1) {
    const kept: OutlinePoint[] = [];
    for (let index = 0; index < result.length; index += 1) {
      const previous = result[(index + result.length - 1) % result.length];
      const current = result[index];
      const next = result[(index + 1) % result.length];
      // A straight-through vertex adds nothing, and a reversal is a zero-width spike left by a
      // clip along the cut line. Neither is a corner of the roof.
      if (cross(previous, current, next) === 0) continue;
      kept.push(current);
    }
    if (kept.length === result.length) break;
    result = kept;
  }
  return result;
}

export function translateOutline(points: OutlinePoint[], dxMm: number, dyMm: number): OutlinePoint[] {
  return points.map((point) => ({ xMm: point.xMm + Math.round(dxMm), yMm: point.yMm + Math.round(dyMm) }));
}

function requireVertex(points: OutlinePoint[], index: number): void {
  if (!Number.isInteger(index) || index < 0 || index >= points.length) {
    throw new OutlineEditError('INDEX_OUT_OF_RANGE', `There is no corner ${index + 1} on this outline.`);
  }
}

/** Move one corner. A move that would cross the outline is refused rather than repaired. */
export function moveVertex(points: OutlinePoint[], index: number, to: OutlinePoint): OutlinePoint[] {
  requireVertex(points, index);
  const next = points.map((point, at) => (at === index ? roundPoint(to) : { ...point }));
  const report = validateOutline(next);
  if (!report.isSimple) {
    throw new OutlineEditError('SELF_INTERSECTION', 'That move would cross the outline. Move the corner somewhere the shape stays valid.');
  }
  if (report.areaMm2 < 1) {
    throw new OutlineEditError('ZERO_AREA', 'That move would flatten the outline to a line.');
  }
  return next;
}

function nearestPointOnSegment(from: OutlinePoint, to: OutlinePoint, point: OutlinePoint): OutlinePoint {
  const dx = to.xMm - from.xMm;
  const dy = to.yMm - from.yMm;
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared === 0) return { ...from };
  const t = ((point.xMm - from.xMm) * dx + (point.yMm - from.yMm) * dy) / lengthSquared;
  const clamped = Math.max(0, Math.min(1, t));
  return {
    xMm: Math.round(from.xMm + clamped * dx),
    yMm: Math.round(from.yMm + clamped * dy),
  };
}

/**
 * Insert a corner on an existing edge. The point is snapped onto the edge; a point too far
 * from the edge is refused, because a corner dragged nowhere near the edge is a different
 * shape, not a new corner.
 */
export function insertVertexOnEdge(
  points: OutlinePoint[],
  edgeIndex: number,
  at: OutlinePoint,
  toleranceMm = 300,
): { points: OutlinePoint[]; vertexIndex: number } {
  requireVertex(points, edgeIndex);
  const from = points[edgeIndex];
  const to = points[(edgeIndex + 1) % points.length];
  const snapped = nearestPointOnSegment(from, to, at);
  if (segmentLengthMm(snapped, at) > toleranceMm) {
    throw new OutlineEditError('NOT_ON_EDGE', 'That point is not on the edge you picked.');
  }
  if (samePoint(snapped, from) || samePoint(snapped, to)) {
    throw new OutlineEditError('NOT_ON_EDGE', 'That point is on a corner; corner positions are edited by dragging the corner.');
  }
  const next = [...points.slice(0, edgeIndex + 1), snapped, ...points.slice(edgeIndex + 1)];
  if (!isSimpleOutline(next)) {
    throw new OutlineEditError('SELF_INTERSECTION', 'That corner would put the outline on top of itself.');
  }
  return { points: next, vertexIndex: edgeIndex + 1 };
}

export function removeVertex(points: OutlinePoint[], index: number): OutlinePoint[] {
  requireVertex(points, index);
  if (points.length <= 3) {
    throw new OutlineEditError('TOO_FEW_VERTICES', 'A roof outline needs three corners; remove the whole section instead.');
  }
  const next = points.filter((_, at) => at !== index).map((point) => ({ ...point }));
  const report = validateOutline(next);
  if (!report.isSimple) {
    throw new OutlineEditError('SELF_INTERSECTION', 'Removing that corner would make the outline cross itself.');
  }
  if (report.areaMm2 < 1) {
    throw new OutlineEditError('ZERO_AREA', 'Removing that corner would leave no roof area.');
  }
  return next;
}

function clipByHalfPlane(
  points: OutlinePoint[],
  axis: OutlineAxis,
  atMm: number,
  side: 'below' | 'above',
): OutlinePoint[] {
  const inside = (point: OutlinePoint) =>
    axis === 'horizontal' ? (side === 'below' ? point.yMm <= atMm : point.yMm >= atMm) : side === 'below' ? point.xMm <= atMm : point.xMm >= atMm;
  const coordinate = axis === 'horizontal' ? 'yMm' : 'xMm';

  const result: OutlinePoint[] = [];
  for (let index = 0; index < points.length; index += 1) {
    const current = points[index];
    const previous = points[(index + points.length - 1) % points.length];
    const currentInside = inside(current);
    const previousInside = inside(previous);
    if (currentInside) {
      if (!previousInside) result.push(intersection(previous, current, coordinate, atMm));
      result.push(current);
    } else if (previousInside) {
      result.push(intersection(previous, current, coordinate, atMm));
    }
  }
  return dedupe(result);
}

function intersection(from: OutlinePoint, to: OutlinePoint, coordinate: 'xMm' | 'yMm', atMm: number): OutlinePoint {
  const other: 'xMm' | 'yMm' = coordinate === 'xMm' ? 'yMm' : 'xMm';
  const delta = to[coordinate] - from[coordinate];
  if (delta === 0) return { ...to };
  const t = (atMm - from[coordinate]) / delta;
  return {
    xMm: coordinate === 'xMm' ? atMm : Math.round(from.xMm + t * (to.xMm - from.xMm)),
    yMm: coordinate === 'yMm' ? atMm : Math.round(from.yMm + t * (to.yMm - from.yMm)),
  } as OutlinePoint & Record<typeof other, number>;
}

function dedupe(points: OutlinePoint[]): OutlinePoint[] {
  const result: OutlinePoint[] = [];
  for (const point of points) {
    const rounded = roundPoint(point);
    if (result.length > 0 && samePoint(result[result.length - 1], rounded)) continue;
    result.push(rounded);
  }
  return result;
}

/**
 * Cut the outline along a straight line parallel to an axis.
 *
 * Both sides must be usable outlines on their own. A cut that leaves a sliver, or a shape
 * that a single polygon cannot describe, is refused with the reason.
 */
export function splitOutline(
  points: OutlinePoint[],
  axis: OutlineAxis,
  atMm: number,
): { first: OutlinePoint[]; second: OutlinePoint[] } {
  // Clipping a shape that touches the cut line leaves a zero-width excursion along it;
  // simplifying removes those vertices without moving the edge.
  const first = simplifyOutline(clipByHalfPlane(points, axis, atMm, 'below'));
  const second = simplifyOutline(clipByHalfPlane(points, axis, atMm, 'above'));
  if (first.length < 3 || second.length < 3 || outlineAreaMm2(first) < 1 || outlineAreaMm2(second) < 1) {
    throw new OutlineEditError('SPLIT_EMPTY', 'That cut leaves nothing on one side. Move the cut inside the outline.');
  }
  if (!isSimpleOutline(first) || !isSimpleOutline(second)) {
    throw new OutlineEditError(
      'SPLIT_NOT_SIMPLE',
      'That cut would need more than one outline on a side. Split the outline into sections first.',
    );
  }
  return { first, second };
}

export function edgesOf(points: OutlinePoint[]): { from: OutlinePoint; to: OutlinePoint; index: number }[] {
  return points.map((point, index) => ({ from: point, to: points[(index + 1) % points.length], index }));
}

export type SharedEdge = {
  from: OutlinePoint;
  to: OutlinePoint;
  lengthMm: number;
  firstEdgeIndex: number;
  secondEdgeIndex: number;
};

/**
 * The straight boundary two polygons share, or null when they only touch at a point.
 *
 * Boundaries that merely overlap partially count: two sections of one roof often meet along
 * part of an edge, and that is the edge the join and the flashing follow.
 */
export function sharedEdgeBetween(first: OutlinePoint[], second: OutlinePoint[]): SharedEdge | null {
  for (const a of edgesOf(first)) {
    for (const b of edgesOf(second)) {
      if (cross(a.from, a.to, b.from) !== 0 || cross(a.from, a.to, b.to) !== 0) continue;
      const direction = { xMm: a.to.xMm - a.from.xMm, yMm: a.to.yMm - a.from.yMm };
      const lengthSquared = direction.xMm * direction.xMm + direction.yMm * direction.yMm;
      if (lengthSquared === 0) continue;
      const project = (point: OutlinePoint) =>
        ((point.xMm - a.from.xMm) * direction.xMm + (point.yMm - a.from.yMm) * direction.yMm) / lengthSquared;
      const low = Math.max(0, Math.min(project(b.from), project(b.to)));
      const high = Math.min(1, Math.max(project(b.from), project(b.to)));
      if (high - low <= 1e-9) continue;
      const pointAt = (t: number): OutlinePoint => ({
        xMm: Math.round(a.from.xMm + t * direction.xMm),
        yMm: Math.round(a.from.yMm + t * direction.yMm),
      });
      const from = pointAt(low);
      const to = pointAt(high);
      return { from, to, lengthMm: segmentLengthMm(from, to), firstEdgeIndex: a.index, secondEdgeIndex: b.index };
    }
  }
  return null;
}

/**
 * Join two outlines that share a boundary into one.
 *
 * The shared boundary is walked in opposite directions, so the merged ring runs around the
 * outside of both. A join that overlaps, or that would need a shape a single polygon cannot
 * describe, is refused.
 */
export function joinOutlines(first: OutlinePoint[], second: OutlinePoint[]): OutlinePoint[] {
  const shared = sharedEdgeBetween(first, second);
  if (!shared) {
    throw new OutlineEditError('NOT_SHARED_EDGE', 'Those sections do not share a boundary, so they cannot be joined.');
  }

  const ring = traceMergedRing(first, second, shared.firstEdgeIndex, shared.secondEdgeIndex);
  if (ring === null) {
    throw new OutlineEditError('NOT_SHARED_EDGE', 'The two sections share a boundary but it is not a matching pair of edges.');
  }
  const cleaned = simplifyOutline(ring);
  if (!isSimpleOutline(cleaned) || outlineAreaMm2(cleaned) < 1) {
    throw new OutlineEditError('JOIN_NOT_SIMPLE', 'Those sections overlap or do not fit together as one outline.');
  }
  return cleaned;
}

function traceMergedRing(
  first: OutlinePoint[],
  second: OutlinePoint[],
  firstEdgeIndex: number,
  secondEdgeIndex: number,
): OutlinePoint[] | null {
  // Walk the first ring from the end of the shared edge back to its start, then the second.
  const firstExit = first[(firstEdgeIndex + 1) % first.length];
  const firstEntry = first[firstEdgeIndex];

  const secondExit = second[(secondEdgeIndex + 1) % second.length];
  const secondEntry = second[secondEdgeIndex];

  const matches = (a: OutlinePoint, b: OutlinePoint) => samePoint(a, b);
  const reversed = matches(firstExit, secondEntry) && matches(firstEntry, secondExit);
  if (!reversed) {
    // The rings run the same way, so reversing one gives the shared edge in opposite directions.
    const flipped = [...second].reverse();
    const index = flipped.findIndex((point) => samePoint(point, firstExit));
    if (index < 0) return null;
    const next = flipped[(index + 1) % flipped.length];
    if (!samePoint(next, firstEntry)) return null;
    return [...rotateFrom(first, firstEdgeIndex + 1), ...rotateFrom(flipped, index + 1)];
  }

  return [...rotateFrom(first, firstEdgeIndex + 1), ...rotateFrom(second, secondEdgeIndex + 1)];
}

function rotateFrom(points: OutlinePoint[], start: number): OutlinePoint[] {
  return [...points.slice(start % points.length), ...points.slice(0, start % points.length)];
}

/** Canonical ring for comparing two outlines: same corners, same order, starting at the origin-most corner. */
export function canonicalOutline(points: OutlinePoint[]): OutlinePoint[] {
  if (points.length === 0) return [];
  const forward = points.map((point) => ({ ...point }));
  const backward = [...forward].reverse();
  const pick = (ring: OutlinePoint[]) => {
    let best = 0;
    for (let index = 1; index < ring.length; index += 1) {
      if (ring[index].yMm < ring[best].yMm || (ring[index].yMm === ring[best].yMm && ring[index].xMm < ring[best].xMm)) {
        best = index;
      }
    }
    return [...ring.slice(best), ...ring.slice(0, best)];
  };
  const a = pick(forward);
  const b = pick(backward);
  const compare = (left: OutlinePoint[], right: OutlinePoint[]) => {
    for (let index = 0; index < left.length; index += 1) {
      if (left[index].xMm !== right[index].xMm) return left[index].xMm - right[index].xMm;
      if (left[index].yMm !== right[index].yMm) return left[index].yMm - right[index].yMm;
    }
    return 0;
  };
  return compare(a, b) <= 0 ? a : b;
}

/** True when two outlines describe the same closed shape. */
export function outlinesEqual(first: OutlinePoint[], second: OutlinePoint[]): boolean {
  if (first.length !== second.length) return false;
  const a = canonicalOutline(simplifyOutline(first));
  const b = canonicalOutline(simplifyOutline(second));
  return a.every((point, index) => samePoint(point, b[index]));
}
