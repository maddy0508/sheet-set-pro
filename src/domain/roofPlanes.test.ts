import { describe, expect, it } from 'vitest';
import { canonicalOutline, outlineAreaMm2, outlineBounds, simplifyOutline, type OutlinePoint } from './outline';
import {
  PlaneEditError,
  divideOutline,
  geometryReadiness,
  joinPlanes,
  planeFeatures,
  planeGeometry,
  planePlanAreaMm2,
  planeSlopeAreaMm2,
  planeSlopeLengthMm,
  setPlaneFall,
  setPlanePitch,
  sharedBoundaries,
  splitPlane,
  validatePlanes,
  type PlaneDraft,
} from './roofPlanes';
import { asRoofPlane, planePlanCorners } from './roof3d';
import { degToMicro } from './units';

/** Synthetic roofs: integer millimetres, a house that does not exist. */
const RECT: OutlinePoint[] = [
  { xMm: 0, yMm: 0 },
  { xMm: 6000, yMm: 0 },
  { xMm: 6000, yMm: 4000 },
  { xMm: 0, yMm: 4000 },
];

const PITCH_225 = degToMicro(22.5);

function totalPlanArea(planes: PlaneDraft[]): number {
  return planes.reduce((sum, plane) => sum + planePlanAreaMm2(plane), 0);
}

describe('dividing an outline into planes', () => {
  it('makes a single plane for a skillion and keeps the outline as its boundary', () => {
    const planes = divideOutline(RECT, 'skillion', { pitchMicrodeg: PITCH_225, fall: 'south' });
    expect(planes).toHaveLength(1);
    expect(planePlanAreaMm2(planes[0])).toBe(24_000_000);
    expect(canonicalOutline(planes[0].boundary)).toEqual(canonicalOutline(RECT));
    expect(planes[0].fall).toBe('south');
  });

  it('makes two planes for a gable, one each side of the ridge', () => {
    const planes = divideOutline(RECT, 'gable', { pitchMicrodeg: PITCH_225, fall: 'south' });
    expect(planes).toHaveLength(2);
    expect(totalPlanArea(planes)).toBe(24_000_000);
    const falls = planes.map((plane) => plane.fall).sort();
    expect(falls).toEqual(['north', 'south']);
  });

  it('makes four planes for a hip: two trapezoids and two hip ends', () => {
    const planes = divideOutline(RECT, 'hip', { pitchMicrodeg: PITCH_225, fall: 'south', hipInsetMm: 1000 });
    expect(planes).toHaveLength(4);
    expect(totalPlanArea(planes)).toBe(24_000_000);
    const shapes = planes
      .map((plane) => ({ fall: plane.fall, width: planeGeometry(plane)?.widthMm, ridge: planeGeometry(plane)?.ridgeWidthMm }))
      .sort((a, b) => String(a.fall).localeCompare(String(b.fall)));
    // The hip ends narrow to nothing at the ridge.
    expect(shapes.filter((shape) => shape.ridge === 0)).toHaveLength(2);
    expect(shapes.filter((shape) => (shape.ridge ?? 0) > 0)).toHaveLength(2);
  });

  it('refuses a hip on an outline that is not a rectangle', () => {
    const lShape: OutlinePoint[] = [
      { xMm: 0, yMm: 0 },
      { xMm: 9000, yMm: 0 },
      { xMm: 9000, yMm: 4000 },
      { xMm: 5000, yMm: 4000 },
      { xMm: 5000, yMm: 8000 },
      { xMm: 0, yMm: 8000 },
    ];
    expect(() => divideOutline(lShape, 'hip', { pitchMicrodeg: PITCH_225, fall: 'south' })).toThrow(PlaneEditError);
  });

  it('derives planes that the existing roof model can draw, corner for corner', () => {
    const planes = divideOutline(RECT, 'hip', { pitchMicrodeg: PITCH_225, fall: 'south', hipInsetMm: 1000 });
    for (const plane of planes) {
      const geometry = planeGeometry(plane);
      expect(geometry).not.toBeNull();
      const engineCorners = planePlanCorners(asRoofPlane(geometry!));
      // The model draws the plane as the operator drew it: same corners, same ground.
      expect(outlineAreaMm2(engineCorners)).toBe(planePlanAreaMm2(plane));
      expect(outlineBounds(engineCorners)).toEqual(outlineBounds(plane.boundary));
      expect(canonicalOutline(simplifyOutline(engineCorners))).toEqual(canonicalOutline(simplifyOutline(plane.boundary)));
    }
  });
});

describe('pitch, slope length and slope area', () => {
  it('keeps plan area and slope area apart, at the plane pitch', () => {
    const planes = divideOutline(RECT, 'skillion', { pitchMicrodeg: degToMicro(30), fall: 'south' });
    const plane = planes[0];
    expect(planePlanAreaMm2(plane)).toBe(24_000_000);
    // 24 m² of plan at 30 degrees is 27.71 m² of roof.
    expect(planeSlopeAreaMm2(plane)).toBe(27_712_824);
    expect(planeSlopeLengthMm(plane)).toBe(4619);
  });

  it('changes slope area when the pitch of one plane changes, and leaves the other alone', () => {
    const planes = divideOutline(RECT, 'gable', { pitchMicrodeg: PITCH_225, fall: 'south' });
    const before = planes.map(planeSlopeAreaMm2);
    const steepened = setPlanePitch(planes, planes[0].id, degToMicro(35));
    expect(planeSlopeAreaMm2(steepened[0])).toBeGreaterThan(before[0]);
    expect(planeSlopeAreaMm2(steepened[1])).toBe(before[1]);
    expect(planePlanAreaMm2(steepened[0])).toBe(planePlanAreaMm2(planes[0]));
  });

  it('refuses a pitch the model cannot hold', () => {
    const planes = divideOutline(RECT, 'skillion', { pitchMicrodeg: PITCH_225, fall: 'south' });
    expect(() => setPlanePitch(planes, planes[0].id, degToMicro(90))).toThrow(PlaneEditError);
    expect(() => setPlanePitch(planes, planes[0].id, -1)).toThrow(PlaneEditError);
  });

  it('mirrors the plane when the fall direction is corrected, keeping its area', () => {
    const planes = divideOutline(RECT, 'gable', { pitchMicrodeg: PITCH_225, fall: 'south' });
    const south = planes.find((plane) => plane.fall === 'south')!;
    const corrected = setPlaneFall(planes, south.id, 'west');
    const flipped = corrected.find((plane) => plane.id === south.id)!;
    expect(flipped.fall).toBe('west');
    expect(planePlanAreaMm2(flipped)).toBe(planePlanAreaMm2(south));
    expect(planeGeometry(flipped)).not.toBeNull();
  });
});

describe('shared boundaries', () => {
  it('finds the ridge two gable planes share', () => {
    const planes = divideOutline(RECT, 'gable', { pitchMicrodeg: PITCH_225, fall: 'south' });
    const shared = sharedBoundaries(planes);
    expect(shared).toHaveLength(1);
    expect(shared[0].lengthMm).toBe(6000);
    expect(shared[0].from.yMm).toBe(2000);
    expect(shared[0].to.yMm).toBe(2000);
  });
});

describe('splitting and joining planes', () => {
  it('splits a plane across the fall into two planes that share an edge', () => {
    const planes = divideOutline(RECT, 'skillion', { pitchMicrodeg: PITCH_225, fall: 'south' });
    const split = splitPlane(planes, planes[0].id, 'horizontal', 2000);
    expect(split).toHaveLength(2);
    expect(totalPlanArea(split)).toBe(totalPlanArea(planes));
    expect(sharedBoundaries(split)).toHaveLength(1);
    expect(split.every((plane) => planeGeometry(plane) !== null)).toBe(true);
    // A cut across the fall is a ridge: the halves face opposite ways and meet at the top.
    expect(split.map((plane) => plane.fall).sort()).toEqual(['north', 'south']);
    expect(planeFeatures(split).filter((feature) => feature.kind === 'ridge')).toHaveLength(1);
  });

  it('refuses a split outside the plane', () => {
    const planes = divideOutline(RECT, 'skillion', { pitchMicrodeg: PITCH_225, fall: 'south' });
    expect(() => splitPlane(planes, planes[0].id, 'horizontal', 9000)).toThrow(PlaneEditError);
  });

  it('joins two panels split along the fall back into one plane', () => {
    const planes = divideOutline(RECT, 'skillion', { pitchMicrodeg: PITCH_225, fall: 'south' });
    const split = splitPlane(planes, planes[0].id, 'vertical', 3000);
    expect(split.map((plane) => plane.fall)).toEqual(['south', 'south']);
    const joined = joinPlanes(split, split[0].id, split[1].id);
    expect(joined).toHaveLength(1);
    expect(planePlanAreaMm2(joined[0])).toBe(24_000_000);
    expect(canonicalOutline(joined[0].boundary)).toEqual(canonicalOutline(RECT));
  });

  it('refuses to join planes at different pitches', () => {
    const planes = divideOutline(RECT, 'skillion', { pitchMicrodeg: PITCH_225, fall: 'south' });
    const split = splitPlane(planes, planes[0].id, 'horizontal', 2000);
    const pitched = setPlanePitch(split, split[0].id, degToMicro(35));
    expect(() => joinPlanes(pitched, pitched[0].id, pitched[1].id)).toThrow(PlaneEditError);
  });

  it('refuses to join two planes that fall different ways', () => {
    const planes = divideOutline(RECT, 'gable', { pitchMicrodeg: PITCH_225, fall: 'south' });
    // The two gable planes share the ridge, but one plane cannot fall both ways.
    expect(() => joinPlanes(planes, planes[0].id, planes[1].id)).toThrow(PlaneEditError);
  });

  it('joins two coplanar panels into the one plane they came from', () => {
    const left: PlaneDraft = {
      id: 'L',
      boundary: [
        { xMm: 0, yMm: 0 },
        { xMm: 3000, yMm: 0 },
        { xMm: 3000, yMm: 4000 },
        { xMm: 0, yMm: 4000 },
      ],
      pitchMicrodeg: PITCH_225,
      fall: 'south',
      source: 'OPERATOR',
      uncertain: false,
    };
    const right: PlaneDraft = {
      ...left,
      id: 'R',
      boundary: [
        { xMm: 3000, yMm: 0 },
        { xMm: 6000, yMm: 0 },
        { xMm: 6000, yMm: 4000 },
        { xMm: 3000, yMm: 4000 },
      ],
    };
    const joined = joinPlanes([left, right], 'L', 'R');
    expect(joined).toHaveLength(1);
    expect(planePlanAreaMm2(joined[0])).toBe(24_000_000);
    expect(canonicalOutline(joined[0].boundary)).toEqual(canonicalOutline(RECT));
  });
});

describe('plane validation and readiness', () => {
  it('accepts the planes a strategy derived from their own outline', () => {
    for (const strategy of ['skillion', 'gable', 'hip'] as const) {
      const planes = divideOutline(RECT, strategy, { pitchMicrodeg: PITCH_225, fall: 'south', hipInsetMm: 1000 });
      const issues = validatePlanes(RECT, planes);
      expect(issues.filter((issue) => issue.severity === 'blocking')).toEqual([]);
      expect(geometryReadiness(RECT, planes).state).toBe('READY');
    }
  });

  it('blocks when there are no planes', () => {
    const issues = validatePlanes(RECT, []);
    expect(issues.map((issue) => issue.ruleId)).toContain('PLN-007');
    expect(geometryReadiness(RECT, []).state).toBe('BLOCKED');
  });

  it('blocks when the planes leave part of the outline uncovered', () => {
    const planes = divideOutline(RECT, 'skillion', { pitchMicrodeg: PITCH_225, fall: 'south' });
    const half = splitPlane(planes, planes[0].id, 'horizontal', 2000).slice(0, 1);
    const readiness = geometryReadiness(RECT, half);
    expect(readiness.state).toBe('BLOCKED');
    expect(readiness.blocking.join(' ')).toContain('12.00 m²');
  });

  it('blocks when two planes cover the same ground', () => {
    const planes = divideOutline(RECT, 'skillion', { pitchMicrodeg: PITCH_225, fall: 'south' });
    const doubled = [...planes, { ...planes[0], id: 'copy' }];
    const issues = validatePlanes(RECT, doubled);
    expect(issues.map((issue) => issue.ruleId)).toContain('PLN-003');
  });

  it('blocks when a plane runs outside the outline', () => {
    const planes = divideOutline(RECT, 'skillion', { pitchMicrodeg: PITCH_225, fall: 'south' });
    const outside: PlaneDraft = {
      ...planes[0],
      boundary: [
        { xMm: 0, yMm: 0 },
        { xMm: 9000, yMm: 0 },
        { xMm: 9000, yMm: 4000 },
        { xMm: 0, yMm: 4000 },
      ],
    };
    const issues = validatePlanes(RECT, [outside]);
    expect(issues.map((issue) => issue.ruleId)).toContain('PLN-005');
  });

  it('blocks a plane the roof model cannot represent, and says why', () => {
    const rotated: PlaneDraft = {
      id: 'rot',
      boundary: [
        { xMm: 0, yMm: 0 },
        { xMm: 4000, yMm: 1000 },
        { xMm: 3000, yMm: 5000 },
        { xMm: -1000, yMm: 4000 },
      ],
      pitchMicrodeg: PITCH_225,
      fall: 'south',
      source: 'OPERATOR',
      uncertain: false,
    };
    const issues = validatePlanes(rotated.boundary, [rotated]);
    expect(issues.map((issue) => issue.ruleId)).toContain('PLN-001');
    expect(planeGeometry(rotated)).toBeNull();
  });
});

describe('roof features', () => {
  it('names the ridge between two gable planes and the eaves at their low edges', () => {
    const planes = divideOutline(RECT, 'gable', { pitchMicrodeg: PITCH_225, fall: 'south' });
    const features = planeFeatures(planes);
    const ridge = features.filter((feature) => feature.kind === 'ridge');
    expect(ridge).toHaveLength(1);
    expect(ridge[0].lengthMm).toBe(6000);
    const eaves = features.filter((feature) => feature.kind === 'eave');
    expect(eaves).toHaveLength(2);
    expect(eaves.every((feature) => feature.lengthMm === 6000)).toBe(true);
  });

  it('names hips on a hipped roof rather than calling every shared edge a ridge', () => {
    const planes = divideOutline(RECT, 'hip', { pitchMicrodeg: PITCH_225, fall: 'south', hipInsetMm: 1000 });
    const features = planeFeatures(planes);
    const hips = features.filter((feature) => feature.kind === 'hip');
    const ridges = features.filter((feature) => feature.kind === 'ridge');
    expect(hips).toHaveLength(4);
    expect(ridges).toHaveLength(1);
  });

  it('marks rake edges as proposals, because only the site says whether they are barges', () => {
    const planes = divideOutline(RECT, 'gable', { pitchMicrodeg: PITCH_225, fall: 'south' });
    const features = planeFeatures(planes);
    const barge = features.filter((feature) => feature.kind === 'barge');
    expect(barge).toHaveLength(4);
    expect(barge.every((feature) => feature.uncertain)).toBe(true);
  });

  it('does not raise a flashing from an edge it cannot classify', () => {
    const planes = divideOutline(RECT, 'hip', { pitchMicrodeg: PITCH_225, fall: 'south', hipInsetMm: 1000 });
    for (const feature of planeFeatures(planes)) {
      expect(feature.kind).not.toBe('box_gutter');
      expect(Number.isFinite(feature.lengthMm)).toBe(true);
    }
  });
});
