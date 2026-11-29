/**
 * Pitch arithmetic: slope factor, hip factor, and pitch input.
 *
 * The slope factor is `1 / cos(pitch)`. It is held in millionths so a length times a factor
 * stays integer arithmetic: the cosine comes from the fixed-point table in `trig.ts`
 * (quarter-degree steps, linear interpolation, worst case 2e-6), and the factor is rounded
 * to the nearest millionth. Over a 20 m slope that is under 0.05 mm, so the rounding is
 * stated here and repeated on screen rather than left implicit.
 *
 * The hip factor is the true 3D length of a 45-degree hip per millimetre of half-span:
 * `sqrt(2 + tan(pitch)^2)`. A hip rises more slowly than the planes it separates, so it is
 * longer than the plan diagonal divided by the slope factor — that mistake is why hand
 * calculations and the roof model disagree whenever someone treats the hip as a rafter.
 */
import { MICRO_UNIT, cosMicro, sinMicro, tanMicro } from './trig';
import { NumericError, mulDivRound } from './units';

/** Slope factor denominators are millionths, matching `trig.ts`. */
export const FACTOR_SCALE = MICRO_UNIT;

/** Pitch is stored in millionths of a degree, as everywhere else in the engine. */
export const MICRODEG_PER_DEG = MICRO_UNIT;

export type FormulaStep = {
  label: string;
  value: string;
};

function assertPitch(pitchMicrodeg: number): void {
  if (!Number.isInteger(pitchMicrodeg)) {
    throw new NumericError('INPUT_OUT_OF_RANGE', 'pitch must be whole micro-degrees');
  }
  if (pitchMicrodeg < 0 || pitchMicrodeg > 89_000_000) {
    throw new NumericError('PITCH_NOT_SUPPORTED', 'pitch must be between 0 and 89 degrees');
  }
}

/**
 * `1 / cos(pitch)` in millionths. 30 degrees gives 1 154 701 (1.1547), 45 degrees 1 414 214.
 */
export function slopeFactorMicro(pitchMicrodeg: number): number {
  assertPitch(pitchMicrodeg);
  const cosine = cosMicro(pitchMicrodeg);
  if (cosine <= 0) throw new NumericError('PITCH_NOT_SUPPORTED', 'the pitch has no cosine');
  return mulDivRound(FACTOR_SCALE, FACTOR_SCALE, cosine);
}

/** The slope factor as a decimal, for display and for comparisons in tests. */
export function slopeFactor(pitchMicrodeg: number): number {
  return slopeFactorMicro(pitchMicrodeg) / FACTOR_SCALE;
}

/** Horizontal run to slope length. */
export function slopeLengthMm(runMm: number, pitchMicrodeg: number): number {
  return mulDivRound(runMm, slopeFactorMicro(pitchMicrodeg), FACTOR_SCALE);
}

/** Slope length back to its horizontal run: the sheeted surface to its plan shadow. */
export function runFromSlopeLengthMm(slopeMm: number, pitchMicrodeg: number): number {
  assertPitch(pitchMicrodeg);
  return mulDivRound(slopeMm, cosMicro(pitchMicrodeg), MICRO_UNIT);
}

/** Rise over a horizontal run: `run x tan(pitch)`. */
export function riseFromRunMm(runMm: number, pitchMicrodeg: number): number {
  const tangent = tanMicro(pitchMicrodeg);
  if (tangent === null) throw new NumericError('PITCH_NOT_SUPPORTED', 'a vertical roof has no run');
  return mulDivRound(runMm, tangent, MICRO_UNIT);
}

/** Rise over a slope length: `slope x sin(pitch)`. */
export function riseFromSlopeLengthMm(slopeMm: number, pitchMicrodeg: number): number {
  assertPitch(pitchMicrodeg);
  return mulDivRound(slopeMm, sinMicro(pitchMicrodeg), MICRO_UNIT);
}

function integerSqrt(value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new NumericError('INPUT_OUT_OF_RANGE', 'square root of a negative length');
  }
  const n = BigInt(Math.trunc(value));
  if (n < 2n) return Number(n);
  let x = n;
  let y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }
  return Number(x);
}

/**
 * `sqrt(2 + tan(pitch)^2)` in millionths: the length of a hip along its incline per
 * millimetre of half-span. 30 degrees gives 1 527 525 (1.5275), the figure the trade uses.
 */
export function hipFactorMicro(pitchMicrodeg: number): number {
  const tangent = tanMicro(pitchMicrodeg);
  if (tangent === null) throw new NumericError('PITCH_NOT_SUPPORTED', 'a vertical roof has no hip factor');
  // 2 + tan^2 is scaled by 1e12; its square root is therefore scaled by 1e6.
  return integerSqrt(2 * MICRO_UNIT * MICRO_UNIT + tangent * tangent);
}

export function hipFactor(pitchMicrodeg: number): number {
  return hipFactorMicro(pitchMicrodeg) / FACTOR_SCALE;
}

/** Hip length across the slope, from the half-span measured on plan. */
export function hipLengthMm(halfSpanMm: number, pitchMicrodeg: number): number {
  return mulDivRound(halfSpanMm, hipFactorMicro(pitchMicrodeg), FACTOR_SCALE);
}

/**
 * Pitch from a rise and run, both in millimetres. `atan2` is used once, on input, so the
 * operator's 6/12 becomes whole micro-degrees before it reaches any calculation.
 */
export function pitchFromRiseRun(riseMm: number, runMm: number): number {
  if (!Number.isFinite(riseMm) || !Number.isFinite(runMm) || runMm <= 0 || riseMm < 0) {
    throw new NumericError('INPUT_OUT_OF_RANGE', 'rise and run must be finite, with a run above zero');
  }
  const degrees = (Math.atan2(riseMm, runMm) * 180) / Math.PI;
  return Math.round(degrees * MICRODEG_PER_DEG);
}

/** Pitch from a ratio written the way a plan writes it: `n/12`, `n:12`, `1:n`, `n:m`. */
export function pitchFromRatio(rise: number, run: number): number {
  if (!Number.isFinite(rise) || !Number.isFinite(run) || run <= 0 || rise < 0) {
    throw new NumericError('INPUT_OUT_OF_RANGE', 'a pitch ratio needs a rise of zero or more and a run above zero');
  }
  return pitchFromRiseRun(rise * 1000, run * 1000);
}

/**
 * Read pitch as an operator writes it: `30`, `30°`, `6/12`, `1:4`, `26.565`.
 * Returns whole micro-degrees, or null when the text is not a pitch.
 */
export function parsePitch(text: string): number | null {
  const trimmed = text.trim().replace(/°|deg/gi, '').trim();
  if (trimmed === '') return null;
  const ratio = /^(\d+(?:\.\d+)?)\s*[/:]\s*(\d+(?:\.\d+)?)$/.exec(trimmed);
  if (ratio) {
    const rise = Number(ratio[1]);
    const run = Number(ratio[2]);
    if (!Number.isFinite(rise) || !Number.isFinite(run) || run <= 0) return null;
    try {
      return pitchFromRatio(rise, run);
    } catch {
      return null;
    }
  }
  const degrees = Number(trimmed);
  if (!Number.isFinite(degrees) || degrees < 0 || degrees >= 90) return null;
  return Math.round(degrees * MICRODEG_PER_DEG);
}

/** The pitch as a rise-in-12 ratio, the way a roofing plan states it. */
export function pitchRatioLabel(pitchMicrodeg: number): string {
  assertPitch(pitchMicrodeg);
  const rise = (sinMicro(pitchMicrodeg) / cosMicro(pitchMicrodeg)) * 12;
  const rounded = Math.round(rise * 100) / 100;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(2).replace(/0$/, '')}/12`;
}
