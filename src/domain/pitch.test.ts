import { describe, expect, it } from 'vitest';
import {
  hipFactor,
  hipLengthMm,
  parsePitch,
  pitchFromRatio,
  pitchFromRiseRun,
  pitchRatioLabel,
  riseFromRunMm,
  riseFromSlopeLengthMm,
  runFromSlopeLengthMm,
  slopeFactor,
  slopeLengthMm,
} from './pitch';

const D = 1_000_000;

describe('slope factor', () => {
  it('matches the reference values roofers use', () => {
    expect(slopeFactor(30 * D)).toBeCloseTo(1.155, 3);
    expect(slopeFactor(45 * D)).toBeCloseTo(1.414, 3);
    expect(slopeFactor(pitchFromRatio(6, 12))).toBeCloseTo(1.118, 3);
  });

  it('is one at zero pitch and grows with the pitch', () => {
    expect(slopeFactor(0)).toBe(1);
    const factors = [0, 10, 22.5, 30, 45, 60].map((deg) => slopeFactor(Math.round(deg * D)));
    for (let i = 1; i < factors.length; i += 1) expect(factors[i]).toBeGreaterThan(factors[i - 1]);
  });

  it('rounds to a millionth, so a 20 m run is inside a tenth of a millimetre', () => {
    const twentyMetres = 20_000;
    const exact = twentyMetres / Math.cos((30 * Math.PI) / 180);
    expect(Math.abs(slopeLengthMm(twentyMetres, 30 * D) - exact)).toBeLessThan(0.1);
  });

  it('converts between run and slope length in both directions', () => {
    const slope = slopeLengthMm(4_000, 30 * D);
    expect(slope).toBe(4_619);
    expect(runFromSlopeLengthMm(slope, 30 * D)).toBe(4_000);
    expect(riseFromRunMm(4_000, 30 * D)).toBe(2_309);
    expect(Math.abs(riseFromSlopeLengthMm(slope, 30 * D) - riseFromRunMm(4_000, 30 * D))).toBeLessThanOrEqual(1);
  });

  it('refuses a pitch it cannot represent', () => {
    expect(() => slopeFactor(89_500_000)).toThrow(/pitch/i);
    expect(() => slopeFactor(30.5 as unknown as number)).toThrow(/whole micro-degrees/i);
  });
});

describe('hip factor', () => {
  it('derives the Stramit hip factor from the pitch', () => {
    expect(hipFactor(30 * D)).toBeCloseTo(1.528, 3);
    expect(hipFactor(45 * D)).toBeCloseTo(Math.sqrt(3), 3);
    expect(hipFactor(0)).toBeCloseTo(Math.SQRT2, 4);
  });

  it('is longer than a rafter but shorter than the plan diagonal at the slope factor', () => {
    // The hip rises more slowly than the planes it separates: rise / half-span, not
    // rise / (half-span x sqrt 2).
    expect(hipFactor(30 * D)).toBeGreaterThan(slopeFactor(30 * D));
    expect(hipFactor(30 * D)).toBeLessThan(slopeFactor(30 * D) * Math.SQRT2);
  });

  it('measures the standard hip end: 4050 mm half-span at 30 degrees', () => {
    expect(hipLengthMm(4_050, 30 * D)).toBe(6_186);
    expect(hipLengthMm(4_050, 30 * D) * 4).toBeGreaterThan(24_700);
  });
});

describe('pitch input', () => {
  it('reads degrees, ratios and the words a plan uses', () => {
    expect(parsePitch('30')).toBe(30 * D);
    expect(parsePitch('30°')).toBe(30 * D);
    expect(parsePitch('6/12')).toBe(pitchFromRatio(6, 12));
    expect(parsePitch('1:4')).toBe(pitchFromRatio(1, 4));
    expect(pitchFactorText('6/12')).toBeCloseTo(1.118, 3);
    expect(parsePitch('')).toBeNull();
    expect(parsePitch('flat')).toBeNull();
    expect(parsePitch('120')).toBeNull();
  });

  it('states a pitch as rise in 12', () => {
    expect(pitchRatioLabel(30 * D)).toBe('6.93/12');
    expect(pitchRatioLabel(pitchFromRatio(6, 12))).toBe('6/12');
    expect(pitchRatioLabel(45 * D)).toBe('12/12');
  });

  it('derives pitch from a rise and run', () => {
    expect(pitchFromRiseRun(3_000, 4_000)).toBeCloseTo(36.87 * D, -3);
  });
});

function pitchFactorText(text: string): number {
  const pitch = parsePitch(text);
  if (pitch === null) throw new Error(`not a pitch: ${text}`);
  return slopeFactor(pitch);
}
