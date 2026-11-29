/**
 * Gutter overhang: the one allowance that changes both the sheeted area and the sheet length.
 *
 * The overhang is a horizontal projection past the eave, so it is added to the ridge-to-fascia
 * run *before* the slope factor is applied. Adding it to a slope length instead shortens every
 * sheet by the factor's own share of the overhang (7.7 mm on a 50 mm gutter at 30 degrees),
 * and that is the mistake this module exists to prevent.
 *
 * It applies at the eave only. A ridge, hip, valley or rake is a join or an open edge of the
 * building, not an edge the sheet runs past, so no overhang is ever added there.
 */
import type { PlaneGeometry } from './types';

/** The trade's default gutter overhang, in millimetres of horizontal projection. */
export const DEFAULT_GUTTER_OVERHANG_MM = 50;

/**
 * Beyond this the projection is a verandah or an eave extension, not a gutter, and the roof
 * model is the wrong place to describe it. The value is accepted but called out, because a
 * sheet 1 m past the wall changes how the roof is fixed as well as how it is measured.
 */
export const UNUSUAL_GUTTER_OVERHANG_MM = 600;

export function isOverhangSetting(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/**
 * The overhang a plane carries: its own value where stated, otherwise the job's setting.
 * A stored zero is a decision ("no overhang here") and is kept, not replaced by the default.
 */
export function resolveOverhangMm(plane: PlaneGeometry, jobOverhangMm: number | null | undefined): number {
  const value = plane.eaveOverhangMm ?? jobOverhangMm ?? DEFAULT_GUTTER_OVERHANG_MM;
  if (!isOverhangSetting(value)) return DEFAULT_GUTTER_OVERHANG_MM;
  return Math.round(value);
}

/** Resolve every plane against the job setting, so one set of geometry feeds every output. */
export function planesWithOverhang<P extends PlaneGeometry>(planes: P[], jobOverhangMm: number | null | undefined): P[] {
  return planes.map((plane) => ({ ...plane, eaveOverhangMm: resolveOverhangMm(plane, jobOverhangMm) }));
}

/** The overhang values in use, for the calculation record and the screen. */
export function overhangSummary(planes: PlaneGeometry[], jobOverhangMm: number): { jobMm: number; planes: number[]; mixed: boolean } {
  const values = planes.map((plane) => resolveOverhangMm(plane, jobOverhangMm));
  const distinct = [...new Set(values)];
  return { jobMm: Math.round(jobOverhangMm), planes: values, mixed: distinct.length > 1 };
}
