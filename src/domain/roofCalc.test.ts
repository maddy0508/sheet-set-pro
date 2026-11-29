import { describe, expect, it } from 'vitest';
import { computeLayout, LAYOUT_RULE_VERSION, sheetLengthBasis } from './layout';
import { DEFAULT_GUTTER_OVERHANG_MM, planesWithOverhang, resolveOverhangMm } from './overhang';
import { hipFactor, parsePitch, slopeFactor } from './pitch';
import { buildRoofModel, suggestFlashings } from './roof3d';
import { divideOutline, planeGeometry } from './roofPlanes';
import type { OutlinePoint } from './outline';
import { calculateFlashing, FLASHING_RULE_VERSION, stramitChecks, stramitHipMm, stramitRidgeMm } from './flashingRules';
import type { PlaneGeometry } from './types';

const D = 1_000_000;

/**
 * A rectangular hip roof at 30 degrees, as the outline editor builds it. The default is a
 * 19.0 m x 8.0 m building: with a 50 mm gutter on every eave that is the 19.1 m x 8.1 m
 * adjusted plan the Stramit example takes its area from.
 */
function hipRoofOver(overhangMm: number, lengthMm = 19_000, widthMm = 8_000) {
  const outline: OutlinePoint[] = [
    { xMm: 0, yMm: 0 },
    { xMm: lengthMm, yMm: 0 },
    { xMm: lengthMm, yMm: widthMm },
    { xMm: 0, yMm: widthMm },
  ];
  const drafts = divideOutline(outline, 'hip', { pitchMicrodeg: 30 * D, fall: 'south' });
  const planes = drafts
    .map((draft) => planeGeometry(draft))
    .filter((plane): plane is PlaneGeometry => plane !== null);
  return planesWithOverhang(planes, overhangMm);
}

function gableRoof(runMm: number, widthMm: number, pitchDeg: number, overhangMm: number): PlaneGeometry[] {
  const outline: OutlinePoint[] = [
    { xMm: 0, yMm: 0 },
    { xMm: widthMm, yMm: 0 },
    { xMm: widthMm, yMm: runMm * 2 },
    { xMm: 0, yMm: runMm * 2 },
  ];
  const drafts = divideOutline(outline, 'gable', { pitchMicrodeg: Math.round(pitchDeg * D), fall: 'south' });
  const planes = drafts
    .map((draft) => planeGeometry(draft))
    .filter((plane): plane is PlaneGeometry => plane !== null);
  return planesWithOverhang(planes, overhangMm);
}

describe('the Stramit reference calculations', () => {
  it('roof area: 19.1 m x 8.1 m at 30 degrees is 178.7 m2', () => {
    const model = buildRoofModel(hipRoofOver(50).map((plane) => ({ ...plane, id: plane.ref, fall: plane.fall ?? 'south', ref: plane.ref })));
    expect(model.planAreaMm2 / 1_000_000).toBeCloseTo(154.71, 2);
    // 154.71 m2 x 1.1547 = 178.65 m2; the manual states about 178.7.
    expect(model.slopeAreaMm2 / 1_000_000).toBeCloseTo(178.7, 0);
    expect(Math.abs(model.slopeAreaMm2 / 1_000_000 - 178.7)).toBeLessThan(0.1);
  });

  it('counts the overhang once, not twice', () => {
    const withGutter = buildRoofModel(
      hipRoofOver(50).map((plane) => ({ ...plane, id: plane.ref, fall: plane.fall ?? 'south', ref: plane.ref })),
    );
    const without = buildRoofModel(
      hipRoofOver(0).map((plane) => ({ ...plane, id: plane.ref, fall: plane.fall ?? 'south', ref: plane.ref })),
    );
    // The 50 mm gutter adds a 100 mm band to each plan dimension: 19.1 x 8.1 less 19 x 8.
    expect((withGutter.planAreaMm2 - without.planAreaMm2) / 1_000_000).toBeCloseTo(2.71, 2);
  });

  it('sheet length: (4000 + 50) x 1.155 is 4678 mm', () => {
    const basis = sheetLengthBasis({ ref: 'P1', xMm: 0, yMm: 0, widthMm: 6_000, lengthMm: 4_619, pitchMicrodeg: 30 * D, eaveOverhangMm: 50 });
    expect(basis.runMm).toBeGreaterThanOrEqual(3_999);
    expect(basis.runMm).toBeLessThanOrEqual(4_001);
    // The manual uses a three-decimal 1.155 and reaches 4677.75. Carrying the factor at full
    // precision reaches 4677.04: under a millimetre apart, and the engine never rounds the
    // factor between steps.
    expect(Math.abs(basis.sheetLengthMm - 4_677.75)).toBeLessThanOrEqual(1);
  });

  it('hip capping: (4000 + 50) x 1.528 x 4 is 24.75 m', () => {
    const hip = stramitHipMm({ halfSpanMm: 4_000, overhangMm: 50, pitchMicrodeg: 30 * D, hips: 4 });
    expect(Math.abs(hip - 24_753.6)).toBeLessThanOrEqual(15);
    expect(hip / 1_000).toBeGreaterThan(24.7);
    expect(hip / 1_000).toBeLessThan(24.8);
  });

  it('ridge capping: (19 - 8) x 1.05 is 11.55 m', () => {
    expect(stramitRidgeMm(19_000, 8_000)).toBe(11_550);
  });

  it('slope factor at 45 degrees is 1.414', () => {
    expect(slopeFactor(45 * D)).toBeCloseTo(1.414, 3);
  });

  it('slope factor for a 6/12 pitch is 1.118', () => {
    const pitch = parsePitch('6/12');
    expect(pitch).not.toBeNull();
    if (pitch === null) return;
    expect(slopeFactor(pitch)).toBeCloseTo(1.118, 3);
  });
});

describe('sheet lengths follow the geometry they were measured from', () => {
  it('adds the overhang on plan, then applies the factor once', () => {
    const lengthMm = 4_619; // 4000 mm of run taken up the slope at 30 degrees
    const basis = sheetLengthBasis({ ref: 'P1', xMm: 0, yMm: 0, widthMm: 6_000, lengthMm, pitchMicrodeg: 30 * D, eaveOverhangMm: 50 });
    expect(basis.sheetLengthMm).toBe(4_677);
    // Folding the overhang in up the slope and scaling the total would add a further 58 mm:
    // that double application is what this basis avoids.
    expect(basis.sheetLengthMm).toBeLessThan(lengthMm + 58 + 1);
    expect(basis.sheetLengthMm).toBeGreaterThan(lengthMm);
  });

  it('gives the same length from the 3D model as from the manual formula', () => {
    const planes = gableRoof(4_000, 6_000, 30, 50);
    const model = buildRoofModel(planes.map((plane) => ({ ...plane, id: plane.ref, fall: plane.fall ?? 'south', ref: plane.ref })));
    const basis = sheetLengthBasis(planes[0]);
    expect(model.surfaces[0].sheetLengthMm).toBe(basis.sheetLengthMm);
    expect(Math.abs(model.surfaces[0].sheetLengthMm - 4_677.75)).toBeLessThanOrEqual(1);
  });

  it('changes with the pitch: a steeper roof needs a longer sheet for the same run', () => {
    const shallow = gableRoof(4_000, 6_000, 22.5, 50);
    const steep = gableRoof(4_000, 6_000, 45, 50);
    expect(sheetLengthBasis(steep[0]).sheetLengthMm).toBeGreaterThan(sheetLengthBasis(shallow[0]).sheetLengthMm);
  });

  it('changes with the overhang, one millimetre for one millimetre of plan projection', () => {
    const none = sheetLengthBasis(gableRoof(4_000, 6_000, 30, 0)[0]).sheetLengthMm;
    const fifty = sheetLengthBasis(gableRoof(4_000, 6_000, 30, 50)[0]).sheetLengthMm;
    expect(fifty - none).toBe(58); // 50 / cos 30 = 57.7, rounded once to whole millimetres
  });

  it('applies the overhang at eaves only, never at a ridge or valley', () => {
    const planes = hipRoofOver(50);
    const model = buildRoofModel(planes.map((plane) => ({ ...plane, id: plane.ref, fall: plane.fall ?? 'south', ref: plane.ref })));
    expect(model.totals.eave).toBeGreaterThan(0);
    // The ridge and hips are joins in the roof: their length is unchanged by a gutter overhang.
    const bare = buildRoofModel(
      hipRoofOver(0).map((plane) => ({ ...plane, id: plane.ref, fall: plane.fall ?? 'south', ref: plane.ref })),
    );
    expect(model.totals.ridge).toBe(bare.totals.ridge);
    expect(model.totals.hip).toBe(bare.totals.hip);
    expect(model.totals.eave).toBe(bare.totals.eave);
  });

  it('lets one plane carry a different overhang', () => {
    const planes = gableRoof(4_000, 6_000, 30, 50);
    const mixed = [planes[0], { ...planes[1], eaveOverhangMm: 150 }];
    expect(resolveOverhangMm(mixed[1], DEFAULT_GUTTER_OVERHANG_MM)).toBe(150);
    const basis = sheetLengthBasis(mixed[1]);
    expect(basis.overhangMm).toBe(150);
    expect(basis.sheetLengthMm).toBe(4_792); // (4000 + 150) / cos 30
  });
});

describe('roof area for shapes the simple formula does not cover', () => {
  it('sums each plane at its own pitch, so an unequal pitch is not averaged', () => {
    const planes: PlaneGeometry[] = [
      { ref: 'P1', xMm: 0, yMm: 0, widthMm: 10_000, lengthMm: 5_000, pitchMicrodeg: 30 * D, fall: 'south', eaveOverhangMm: 50 },
      { ref: 'P2', xMm: 0, yMm: 5_000, widthMm: 10_000, lengthMm: 5_000, pitchMicrodeg: 45 * D, fall: 'north', eaveOverhangMm: 50 },
    ];
    const model = buildRoofModel(planes.map((plane) => ({ ...plane, id: plane.ref })));
    const south = 10_000 * (4_330 + 50); // 5000 up the slope is 4330 on plan
    const north = 10_000 * (3_536 + 50); // 5000 up the slope is 3536 on plan at 45 degrees
    expect(model.planAreaMm2).toBeGreaterThanOrEqual(south + north - 2_000);
    expect(model.planAreaMm2).toBeLessThanOrEqual(south + north + 2_000);
    expect(model.slopeAreaMm2).toBeGreaterThan(model.planAreaMm2);
  });

  it('handles a skillion with no ridge or hip at all', () => {
    const planes: PlaneGeometry[] = [
      { ref: 'P1', xMm: 0, yMm: 0, widthMm: 6_000, lengthMm: 4_619, pitchMicrodeg: 30 * D, fall: 'south', eaveOverhangMm: 50 },
    ];
    const model = buildRoofModel(planes.map((plane) => ({ ...plane, id: 'p1' })));
    expect(model.totals.ridge).toBe(0);
    expect(model.totals.hip).toBe(0);
    expect(Math.abs(model.slopeAreaMm2 - 6_000 * 4_677)).toBeLessThan(3_000); // inside 0.003 m2
  });
});

describe('flashing quantities and laps', () => {
  it('keeps the hip base run and its lap as separate figures', () => {
    const hip = calculateFlashing('hip', 24_754);
    expect(hip.baseMm).toBe(24_754);
    expect(hip.allowanceBp).toBeNull();
    expect(hip.lapMm).toBe(0);
    expect(hip.totalMm).toBe(24_754);
    expect(hip.note).toMatch(/confirm/i);
  });

  it('adds the 5% ridge allowance and nothing else', () => {
    const ridge = calculateFlashing('ridge', 11_000);
    expect(ridge.baseMm).toBe(11_000);
    expect(ridge.lapMm).toBe(550);
    expect(ridge.totalMm).toBe(11_550);
  });

  it('does not apply the ridge allowance to valley, barge or apron', () => {
    for (const kind of ['valley', 'barge', 'apron'] as const) {
      const quantity = calculateFlashing(kind, 10_000);
      expect(quantity.allowanceBp).toBeNull();
      expect(quantity.totalMm).toBe(10_000);
    }
  });

  it('carries a rule version with every quantity', () => {
    expect(calculateFlashing('ridge', 1_000).ruleVersion).toBe(FLASHING_RULE_VERSION);
    expect(LAYOUT_RULE_VERSION).toMatch(/^ssp-/);
  });

  it('checks the manual hip figure against a rectangular hip roof', () => {
    const planes = hipRoofOver(50);
    const model = buildRoofModel(planes.map((plane) => ({ ...plane, id: plane.ref, fall: plane.fall ?? 'south', ref: plane.ref })));
    const runs = suggestFlashings(model, () => 50);
    const checks = stramitChecks({
      ridgeRunMm: runs.find((run) => run.kind === 'ridge')?.lengthMm ?? 0,
      hipRunMm: runs.find((run) => run.kind === 'hip')?.lengthMm ?? 0,
      hipCount: model.edges.filter((edge) => edge.kind === 'hip').length,
      // Building dimensions, not the adjusted plan: the function adds the overhang itself.
      buildingLengthMm: 19_000,
      buildingWidthMm: 8_000,
      overhangMm: 50,
      pitchMicrodeg: 30 * D,
      rectangularHip: true,
    });
    const hip = checks.find((check) => check.name === 'Hip capping');
    expect(hip?.applicable).toBe(true);
    // The model's 3D hip edges and the manual formula agree to a couple of millimetres.
    expect(Math.abs(hip?.differenceMm ?? 0)).toBeLessThanOrEqual(30);
    const ridge = checks.find((check) => check.name === 'Ridge capping');
    expect(Math.abs(ridge?.differenceMm ?? 0)).toBeLessThanOrEqual(30);
  });

  it('withholds the manual figures on a roof the formula does not describe', () => {
    const checks = stramitChecks({
      ridgeRunMm: 5_000,
      hipRunMm: 9_000,
      hipCount: 2,
      buildingLengthMm: 12_000,
      buildingWidthMm: 6_000,
      overhangMm: 50,
      pitchMicrodeg: 30 * D,
      rectangularHip: false,
    });
    expect(checks.every((check) => !check.applicable)).toBe(true);
    expect(checks[0].note).toMatch(/does not describe/i);
  });
});

describe('layout rules', () => {
  const rules = { effectiveCoverMm: 762, maxLengthMm: 8_200, lapTransverseMm: 150, topAllowanceMm: 0 };

  it('splits a sheet at the maximum length and nothing more', () => {
    const planes = gableRoof(5_000, 6_000, 30, 50);
    const layout = computeLayout(planes, rules);
    expect(layout.ok).toBe(true);
    if (!layout.ok) return;
    // (5000 + 50) x 1.155 = 5833: inside one sheet.
    expect(layout.planes[0].segments).toHaveLength(1);
    expect(Math.abs(layout.planes[0].basis.sheetLengthMm - 5_833.6)).toBeLessThanOrEqual(3);
  });

  it('reports the run, overhang, factor and result for every plane', () => {
    const layout = computeLayout(gableRoof(4_000, 6_000, 30, 50), rules);
    if (!layout.ok) throw new Error(layout.reason);
    for (const plane of layout.planes) {
      expect(plane.basis.runMm).toBeGreaterThan(3_990);
      expect(plane.basis.overhangMm).toBe(50);
      expect(plane.basis.slopeFactorMicro).toBe(Math.round(1_000_000 / Math.cos(Math.PI / 6)));
      expect(plane.basis.targetLengthMm).toBe(4_677);
    }
  });
});

describe('hip factor', () => {
  it('is derived from the pitch, not typed in', () => {
    expect(hipFactor(30 * D)).toBeCloseTo(1.5275, 3);
    expect(hipFactor(15 * D)).toBeLessThan(hipFactor(30 * D));
    expect(hipFactor(45 * D)).toBeGreaterThan(hipFactor(30 * D));
  });
});
