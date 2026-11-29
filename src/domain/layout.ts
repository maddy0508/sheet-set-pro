import { NumericError, ceilDiv } from './units';
import type { PlaneGeometry } from './types';
import { runFromSlopeLengthMm, slopeFactorMicro, slopeLengthMm } from './pitch';

export type LayoutRules = {
  effectiveCoverMm: number | null;
  maxLengthMm: number | null;
  lapTransverseMm: number;
  /**
   * Optional lap of the sheet past the ridge. Zero unless a product rule states one: the
   * Stramit sheet length is the eave-to-ridge run plus the gutter overhang, up the slope.
   */
  topAllowanceMm: number;
};

export type LayoutSegment = { index: number; lengthMm: number };

/**
 * How one plane's sheet length was reached, kept alongside the number so the operator can
 * repeat the arithmetic by hand: run, overhang, pitch, factor, result.
 */
export type SheetLengthBasis = {
  /** Horizontal run ridge to fascia, from the plane's own geometry. */
  runMm: number;
  /** Gutter overhang applied at this plane's eave. */
  overhangMm: number;
  /** Ridge-to-fascia run plus overhang: the distance the sheet spans on plan. */
  adjustedRunMm: number;
  pitchMicrodeg: number;
  /** `1 / cos(pitch)` in millionths. */
  slopeFactorMicro: number;
  /** Sheeted length along the slope, before any ridge lap. */
  sheetLengthMm: number;
  /** Ridge lap added on top, zero unless configured. */
  topAllowanceMm: number;
  /** `sheetLengthMm + topAllowanceMm`: what the layout cuts to. */
  targetLengthMm: number;
};

export type PlaneLayout = {
  ref: string;
  courses: number;
  segmentsPerCourse: number;
  segments: LayoutSegment[];
  sheetCount: number;
  coveredWidthMm: number;
  overhangMm: number;
  areaMm2: number;
  basis: SheetLengthBasis;
};

export type LayoutResult =
  | { ok: true; planes: PlaneLayout[]; totalSheets: number; totalSheetLengthMm: number }
  | { ok: false; code: string; reason: string };

/** The rule set this module implements. Recorded with every calculation. */
export const LAYOUT_RULE_VERSION = 'ssp-sheet-length-1.0.0';

/** Gutter overhang this plane carries: its own value, or none. */
function overhangOf(plane: PlaneGeometry): number {
  const value = plane.eaveOverhangMm ?? 0;
  return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

/**
 * Sheeted length for one plane.
 *
 * `sheet length = (horizontal run + overhang) x slope factor`
 *
 * The plane stores its length along the slope, so the horizontal run is recovered first and
 * the factor is applied once. Applying the factor to the stored slope length as well would
 * lengthen every sheet by the factor twice, which is the mistake this function exists to
 * prevent.
 */
export function sheetLengthBasis(plane: PlaneGeometry, topAllowanceMm = 0): SheetLengthBasis {
  const runMm = runFromSlopeLengthMm(plane.lengthMm, plane.pitchMicrodeg);
  const overhangMm = overhangOf(plane);
  const adjustedRunMm = runMm + overhangMm;
  const sheetLengthMm = slopeLengthMm(adjustedRunMm, plane.pitchMicrodeg);
  return {
    runMm,
    overhangMm,
    adjustedRunMm,
    pitchMicrodeg: plane.pitchMicrodeg,
    slopeFactorMicro: slopeFactorMicro(plane.pitchMicrodeg),
    sheetLengthMm,
    topAllowanceMm: Math.max(0, Math.round(topAllowanceMm)),
    targetLengthMm: sheetLengthMm + Math.max(0, Math.round(topAllowanceMm)),
  };
}

function usableLengthFor(rules: LayoutRules): number {
  return (rules.maxLengthMm ?? 0) - rules.lapTransverseMm;
}

function segmentLengths(targetLengthMm: number, usableLengthMm: number): LayoutSegment[] {
  const segmentCount = ceilDiv(targetLengthMm, usableLengthMm);
  const segments: LayoutSegment[] = [];
  let remaining = targetLengthMm;
  for (let i = 0; i < segmentCount; i += 1) {
    const length = Math.min(usableLengthMm, remaining);
    if (length <= 0) throw new NumericError('GEOMETRY_DEGENERATE', 'segment length collapsed to zero');
    segments.push({ index: i + 1, lengthMm: length });
    remaining -= length;
  }
  return segments;
}

/**
 * Sheet layout for one roof revision.
 *
 * Courses use the effective cover width, not the nominal width: using the nominal width
 * leaves the roof one lap short per course.
 */
export function computeLayout(planes: PlaneGeometry[], rules: LayoutRules): LayoutResult {
  if (rules.effectiveCoverMm === null || rules.effectiveCoverMm <= 0) {
    return { ok: false, code: 'RULE_MISSING', reason: 'Effective cover width is not configured for this product.' };
  }
  if (rules.maxLengthMm === null || rules.maxLengthMm <= 0) {
    return { ok: false, code: 'RULE_MISSING', reason: 'Maximum sheet length is not configured for this product.' };
  }
  if (planes.length === 0) {
    return { ok: false, code: 'GEOMETRY_DEGENERATE', reason: 'No roof planes to lay out.' };
  }

  const usableLengthMm = usableLengthFor(rules);
  if (usableLengthMm <= 0) {
    return { ok: false, code: 'RULE_MISSING', reason: 'Transverse lap leaves no usable sheet length.' };
  }

  const layouts: PlaneLayout[] = [];
  let totalSheets = 0;
  let totalSheetLengthMm = 0;

  for (const plane of planes) {
    const basis = sheetLengthBasis(plane, rules.topAllowanceMm);
    const courses = ceilDiv(plane.widthMm, rules.effectiveCoverMm);
    const segments = segmentLengths(basis.targetLengthMm, usableLengthMm);
    const sheetCount = courses * segments.length;
    const coveredWidthMm = courses * rules.effectiveCoverMm;

    totalSheets += sheetCount;
    totalSheetLengthMm += segments.reduce((sum, s) => sum + s.lengthMm, 0) * courses;

    layouts.push({
      ref: plane.ref,
      courses,
      segmentsPerCourse: segments.length,
      segments,
      sheetCount,
      coveredWidthMm,
      overhangMm: coveredWidthMm - plane.widthMm,
      areaMm2: plane.widthMm * plane.lengthMm,
      basis,
    });
  }

  return { ok: true, planes: layouts, totalSheets, totalSheetLengthMm };
}
