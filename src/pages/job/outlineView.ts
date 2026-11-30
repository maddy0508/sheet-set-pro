import type { GeometryRevision } from '@/domain/geometryRevision';
import { describeImagery } from '@/domain/imagery';
import { outlineAreaMm2, outlineBounds, outlinePerimeterMm, type OutlinePoint } from '@/domain/outline';
import {
  planePlanAreaMm2,
  planeSlopeAreaMm2,
  totalSlopeAreaMm2,
  type PlaneDraft,
} from '@/domain/roofPlanes';
import { formatAreaM2, formatMm, microToDeg } from '@/domain/units';

/**
 * Turning the roof into something that can be drawn and pointed at.
 *
 * The plan frame is millimetres with +y to the south; the screen is CSS pixels with +y down.
 * Both increase downwards, so the mapping is a uniform scale and a translation — no rotation,
 * no flip — which keeps a north-facing edge at the top of the drawing, as an operator expects.
 */

export type ScreenPoint = { x: number; y: number };
export type PlotSize = { width: number; height: number };
export type PlotTransform = { scale: number; offsetX: number; offsetY: number };

const MIN_EXTENT_MM = 1000;

export function plotBounds(points: OutlinePoint[]): { minXMm: number; minYMm: number; maxXMm: number; maxYMm: number } {
  if (points.length === 0) return { minXMm: 0, minYMm: 0, maxXMm: 1, maxYMm: 1 };
  const bounds = outlineBounds(points);
  return {
    minXMm: bounds.minXMm,
    minYMm: bounds.minYMm,
    maxXMm: bounds.maxXMm > bounds.minXMm ? bounds.maxXMm : bounds.minXMm + 1,
    maxYMm: bounds.maxYMm > bounds.minYMm ? bounds.maxYMm : bounds.minYMm + 1,
  };
}

export function fitPlot(points: OutlinePoint[], size: PlotSize, paddingPx: number): PlotTransform {
  const bounds = plotBounds(points);
  const widthMm = Math.max(MIN_EXTENT_MM, bounds.maxXMm - bounds.minXMm);
  const heightMm = Math.max(MIN_EXTENT_MM * 0.6, bounds.maxYMm - bounds.minYMm);
  const usableWidth = Math.max(40, size.width - paddingPx * 2);
  const usableHeight = Math.max(40, size.height - paddingPx * 2);
  const scale = Math.min(usableWidth / widthMm, usableHeight / heightMm);
  return {
    scale,
    offsetX: paddingPx + (usableWidth - widthMm * scale) / 2 - bounds.minXMm * scale,
    offsetY: paddingPx + (usableHeight - heightMm * scale) / 2 - bounds.minYMm * scale,
  };
}

export function planToScreen(point: OutlinePoint, plot: PlotTransform): ScreenPoint {
  return { x: plot.offsetX + point.xMm * plot.scale, y: plot.offsetY + point.yMm * plot.scale };
}

export function screenToPlan(point: ScreenPoint, plot: PlotTransform): OutlinePoint {
  return {
    xMm: Math.round((point.x - plot.offsetX) / plot.scale),
    yMm: Math.round((point.y - plot.offsetY) / plot.scale),
  };
}

export function snapToGrid(point: OutlinePoint, gridMm: number): OutlinePoint {
  if (!Number.isFinite(gridMm) || gridMm <= 0) return { xMm: Math.round(point.xMm), yMm: Math.round(point.yMm) };
  return {
    xMm: Math.round(point.xMm / gridMm) * gridMm,
    yMm: Math.round(point.yMm / gridMm) * gridMm,
  };
}

export type VertexHandle = { index: number; x: number; y: number };

export function vertexHandles(points: OutlinePoint[], plot: PlotTransform): VertexHandle[] {
  return points.map((point, index) => ({ index, ...planToScreen(point, plot) }));
}

export function hitVertex(points: OutlinePoint[], at: ScreenPoint, plot: PlotTransform, radiusPx = 12): number | null {
  let best: { index: number; distance: number } | null = null;
  for (const handle of vertexHandles(points, plot)) {
    const distance = Math.hypot(handle.x - at.x, handle.y - at.y);
    if (distance <= radiusPx && (!best || distance < best.distance)) best = { index: handle.index, distance };
  }
  return best ? best.index : null;
}

function distanceToSegment(at: ScreenPoint, from: ScreenPoint, to: ScreenPoint): number {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared === 0) return Math.hypot(at.x - from.x, at.y - from.y);
  const t = Math.max(0, Math.min(1, ((at.x - from.x) * dx + (at.y - from.y) * dy) / lengthSquared));
  return Math.hypot(at.x - (from.x + t * dx), at.y - (from.y + t * dy));
}

export function hitEdge(points: OutlinePoint[], at: ScreenPoint, plot: PlotTransform, tolerancePx = 10): number | null {
  let best: { index: number; distance: number } | null = null;
  for (let index = 0; index < points.length; index += 1) {
    const from = planToScreen(points[index], plot);
    const to = planToScreen(points[(index + 1) % points.length], plot);
    const distance = distanceToSegment(at, from, to);
    if (distance <= tolerancePx && (!best || distance < best.distance)) best = { index, distance };
  }
  return best ? best.index : null;
}

function pointInPolygon(points: OutlinePoint[], at: ScreenPoint, plot: PlotTransform): boolean {
  let inside = false;
  for (let index = 0, previous = points.length - 1; index < points.length; previous = index, index += 1) {
    const current = planToScreen(points[index], plot);
    const before = planToScreen(points[previous], plot);
    const crosses = current.y > at.y !== before.y > at.y;
    if (crosses && at.x < ((before.x - current.x) * (at.y - current.y)) / (before.y - current.y) + current.x) {
      inside = !inside;
    }
  }
  return inside;
}

/** The plane under the pointer, smallest first so a small hip end inside a big plane wins. */
export function hitPlane(planes: PlaneDraft[], at: ScreenPoint, plot: PlotTransform): string | null {
  const candidates = planes
    .filter((plane) => pointInPolygon(plane.boundary, at, plot))
    .sort((first, second) => planePlanAreaMm2(first) - planePlanAreaMm2(second));
  return candidates[0]?.id ?? null;
}

export type FlowArrow = { from: OutlinePoint; to: OutlinePoint };

export function fallArrow(plane: PlaneDraft): FlowArrow {
  const bounds = outlineBounds(plane.boundary);
  const centre = {
    xMm: Math.round((bounds.minXMm + bounds.maxXMm) / 2),
    yMm: Math.round((bounds.minYMm + bounds.maxYMm) / 2),
  };
  const reach = isVertical(plane) ? (bounds.maxYMm - bounds.minYMm) / 3 : (bounds.maxXMm - bounds.minXMm) / 3;
  switch (plane.fall) {
    case 'north':
      return { from: centre, to: { xMm: centre.xMm, yMm: Math.round(centre.yMm - reach) } };
    case 'south':
      return { from: centre, to: { xMm: centre.xMm, yMm: Math.round(centre.yMm + reach) } };
    case 'east':
      return { from: centre, to: { xMm: Math.round(centre.xMm + reach), yMm: centre.yMm } };
    case 'west':
      return { from: centre, to: { xMm: Math.round(centre.xMm - reach), yMm: centre.yMm } };
  }
}

function isVertical(plane: PlaneDraft): boolean {
  return plane.fall === 'north' || plane.fall === 'south';
}

export type PlaneLabel = { pitchDeg: string; fall: string; areaM2: string };

export function planeLabel(plane: PlaneDraft): PlaneLabel {
  return {
    pitchDeg: microToDeg(plane.pitchMicrodeg).toFixed(1),
    fall: plane.fall,
    areaM2: (planePlanAreaMm2(plane) / 1_000_000).toFixed(2),
  };
}

export type GeometrySummary = {
  planAreaM2: string;
  roofAreaM2: string;
  perimeterM: string;
  planeCount: string;
  pitch: string;
};

export function geometrySummary(outline: OutlinePoint[], planes: PlaneDraft[]): GeometrySummary {
  if (outline.length < 3) {
    return { planAreaM2: '—', roofAreaM2: '—', perimeterM: '—', planeCount: String(planes.length), pitch: '—' };
  }
  const pitches = planes.map((plane) => plane.pitchMicrodeg);
  const pitchRange =
    pitches.length === 0
      ? '—'
      : Math.min(...pitches) === Math.max(...pitches)
        ? `${microToDeg(pitches[0]).toFixed(1)}°`
        : `${microToDeg(Math.min(...pitches)).toFixed(1)}°–${microToDeg(Math.max(...pitches)).toFixed(1)}°`;

  return {
    planAreaM2: formatAreaM2(outlineAreaMm2(outline)).replace(' m²', ''),
    roofAreaM2: formatAreaM2(totalSlopeAreaMm2(planes)).replace(' m²', ''),
    perimeterM: (outlinePerimeterMm(outline) / 1000).toFixed(2),
    planeCount: String(planes.length),
    pitch: pitchRange,
  };
}

/** One line per plane, for the list beside the drawing. */
export function planeRows(planes: PlaneDraft[], features: { planes: string[]; kind: string; lengthMm: number }[]) {
  return planes.map((plane) => {
    const shared = features.filter((feature) => feature.planes.length > 1 && feature.planes.includes(plane.id));
    return {
      id: plane.id,
      fall: plane.fall,
      pitchDeg: microToDeg(plane.pitchMicrodeg).toFixed(1),
      planAreaM2: (planePlanAreaMm2(plane) / 1_000_000).toFixed(2),
      roofAreaM2: (planeSlopeAreaMm2(plane) / 1_000_000).toFixed(2),
      source: plane.source,
      uncertain: plane.uncertain,
      edges: shared.map((feature) => `${feature.kind} ${formatMm(feature.lengthMm)}`).join(', '),
    };
  });
}

export type RevisionRow = { id: string; title: string; detail: string; state: GeometryRevision['state'] };

export function revisionSummary(revisions: GeometryRevision[]): RevisionRow[] {
  return revisions.map((revision) => {
    const when = revision.acceptedAt ?? revision.createdAt;
    const date = new Date(when);
    const stamp = Number.isNaN(date.getTime())
      ? ''
      : ` · ${date.toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric' })}`;
    return {
      id: revision.id,
      title: `Revision ${revision.revision}`,
      detail: `${revision.state.toLowerCase()} · ${revision.metrics.planeCount} plane${
        revision.metrics.planeCount === 1 ? '' : 's'
      } · ${formatAreaM2(revision.metrics.slopeAreaMm2)}${stamp}${
        revision.provenance.kind === 'aerial' ? ` · ${describeImagery(revision.provenance.imagery)}` : ''
      }`,
      state: revision.state,
    };
  });
}
