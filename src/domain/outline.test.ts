import { describe, expect, it } from 'vitest';
import {
  OutlineEditError,
  insertVertexOnEdge,
  joinOutlines,
  moveVertex,
  outlineAreaMm2,
  outlineBounds,
  outlinePerimeterMm,
  removeVertex,
  simplifyOutline,
  splitOutline,
  translateOutline,
  validateOutline,
  type OutlinePoint,
} from './outline';

/** Synthetic shapes: integer millimetres in the job plan frame, never a real property. */
const RECT: OutlinePoint[] = [
  { xMm: 0, yMm: 0 },
  { xMm: 6000, yMm: 0 },
  { xMm: 6000, yMm: 4000 },
  { xMm: 0, yMm: 4000 },
];

/** An L-shaped footprint: the shape a rectangular-only editor cannot represent. */
const L_SHAPE: OutlinePoint[] = [
  { xMm: 0, yMm: 0 },
  { xMm: 9000, yMm: 0 },
  { xMm: 9000, yMm: 4000 },
  { xMm: 5000, yMm: 4000 },
  { xMm: 5000, yMm: 8000 },
  { xMm: 0, yMm: 8000 },
];

function ruleIds(points: OutlinePoint[]): string[] {
  return validateOutline(points).issues.map((issue) => issue.ruleId);
}

describe('outline measurement', () => {
  it('measures a rectangle in whole square millimetres and millimetres', () => {
    expect(outlineAreaMm2(RECT)).toBe(24_000_000);
    expect(outlinePerimeterMm(RECT)).toBe(20_000);
    expect(outlineBounds(RECT)).toEqual({ minXMm: 0, minYMm: 0, maxXMm: 6000, maxYMm: 4000 });
  });

  it('measures an L-shaped footprint without rounding the notch away', () => {
    // 9000 x 8000 minus the 4000 x 4000 notch.
    expect(outlineAreaMm2(L_SHAPE)).toBe(72_000_000 - 16_000_000);
  });

  it('is unaffected by the direction the outline is wound', () => {
    expect(outlineAreaMm2([...RECT].reverse())).toBe(outlineAreaMm2(RECT));
  });
});

describe('outline validation', () => {
  it('accepts a simple rectangle', () => {
    const report = validateOutline(RECT);
    expect(report.isValid).toBe(true);
    expect(report.issues.filter((issue) => issue.severity === 'blocking')).toEqual([]);
  });

  it('refuses fewer than three vertices', () => {
    expect(ruleIds(RECT.slice(0, 2))).toContain('OUT-001');
    expect(validateOutline([]).isValid).toBe(false);
  });

  it('refuses a repeated vertex', () => {
    const repeated = [RECT[0], RECT[1], { ...RECT[1] }, RECT[2], RECT[3]];
    expect(ruleIds(repeated)).toContain('OUT-002');
  });

  it('refuses a self-intersecting outline', () => {
    const bowtie: OutlinePoint[] = [
      { xMm: 0, yMm: 0 },
      { xMm: 6000, yMm: 4000 },
      { xMm: 6000, yMm: 0 },
      { xMm: 0, yMm: 4000 },
    ];
    const report = validateOutline(bowtie);
    expect(ruleIds(bowtie)).toContain('OUT-003');
    expect(report.isSimple).toBe(false);
  });

  it('refuses an outline with no area', () => {
    const line: OutlinePoint[] = [
      { xMm: 0, yMm: 0 },
      { xMm: 3000, yMm: 0 },
      { xMm: 6000, yMm: 0 },
    ];
    expect(ruleIds(line)).toContain('OUT-004');
  });

  it('reports a redundant vertex as a warning, not a block', () => {
    const withMidpoint = [RECT[0], { xMm: 3000, yMm: 0 }, RECT[1], RECT[2], RECT[3]];
    const report = validateOutline(withMidpoint);
    expect(report.issues.map((issue) => issue.ruleId)).toContain('OUT-005');
    expect(report.isValid).toBe(true);
  });

  it('simplifies duplicates and redundant vertices without changing the shape', () => {
    const noisy = [RECT[0], { ...RECT[0] }, { xMm: 3000, yMm: 0 }, RECT[1], RECT[2], RECT[3]];
    const simplified = simplifyOutline(noisy);
    expect(simplified).toHaveLength(4);
    expect(outlineAreaMm2(simplified)).toBe(outlineAreaMm2(RECT));
  });
});

describe('outline editing', () => {
  it('moves a vertex and rounds it to the millimetre', () => {
    const moved = moveVertex(RECT, 1, { xMm: 6500.4, yMm: -12.6 });
    expect(moved[1]).toEqual({ xMm: 6500, yMm: -13 });
    expect(moved).toHaveLength(4);
  });

  it('refuses a move that would make the outline cross itself', () => {
    // Dragging the south-east corner past the south-west corner inverts the rectangle.
    expect(() => moveVertex(RECT, 1, { xMm: -2000, yMm: 0 })).toThrow(OutlineEditError);
  });

  it('refuses a vertex index that does not exist', () => {
    try {
      moveVertex(RECT, 9, { xMm: 0, yMm: 0 });
      expect.unreachable();
    } catch (error) {
      expect((error as OutlineEditError).code).toBe('INDEX_OUT_OF_RANGE');
    }
  });

  it('inserts a vertex on an edge without changing the area', () => {
    const { points, vertexIndex } = insertVertexOnEdge(RECT, 0, { xMm: 3000, yMm: 0 });
    expect(points).toHaveLength(5);
    expect(points[vertexIndex]).toEqual({ xMm: 3000, yMm: 0 });
    expect(outlineAreaMm2(points)).toBe(outlineAreaMm2(RECT));
  });

  it('snaps an inserted vertex onto a diagonal edge', () => {
    const triangle: OutlinePoint[] = [
      { xMm: 0, yMm: 0 },
      { xMm: 6000, yMm: 0 },
      { xMm: 0, yMm: 3000 },
    ];
    const { points, vertexIndex } = insertVertexOnEdge(triangle, 1, { xMm: 3100, yMm: 1600 });
    // The nearest point on the 6000,0 -> 0,3000 edge, rounded to the millimetre.
    expect(points[vertexIndex]).toEqual({ xMm: 3040, yMm: 1480 });
    expect(outlineAreaMm2(points)).toBe(outlineAreaMm2(triangle));
  });

  it('refuses an inserted vertex far from the edge it is meant to sit on', () => {
    try {
      insertVertexOnEdge(RECT, 0, { xMm: 3000, yMm: 900 });
      expect.unreachable();
    } catch (error) {
      expect((error as OutlineEditError).code).toBe('NOT_ON_EDGE');
    }
  });

  it('removes a redundant vertex without changing the area', () => {
    const withMidpoint = [RECT[0], { xMm: 3000, yMm: 0 }, RECT[1], RECT[2], RECT[3]];
    const removed = removeVertex(withMidpoint, 1);
    expect(removed).toHaveLength(4);
    expect(outlineAreaMm2(removed)).toBe(outlineAreaMm2(RECT));
  });

  it('refuses to remove a vertex down to a line', () => {
    const triangle: OutlinePoint[] = [
      { xMm: 0, yMm: 0 },
      { xMm: 6000, yMm: 0 },
      { xMm: 0, yMm: 3000 },
    ];
    expect(() => removeVertex(triangle, 2)).toThrow(OutlineEditError);
  });

  it('translates an outline without resizing it', () => {
    const moved = translateOutline(L_SHAPE, 1000, -500);
    expect(outlineAreaMm2(moved)).toBe(outlineAreaMm2(L_SHAPE));
    expect(outlineBounds(moved).minXMm).toBe(1000);
    expect(outlineBounds(moved).minYMm).toBe(-500);
  });
});

describe('splitting and joining outlines', () => {
  it('splits a rectangle into two halves that share an edge', () => {
    const { first, second } = splitOutline(RECT, 'horizontal', 2000);
    expect(outlineAreaMm2(first) + outlineAreaMm2(second)).toBe(outlineAreaMm2(RECT));
    expect(validateOutline(first).isValid).toBe(true);
    expect(validateOutline(second).isValid).toBe(true);
    const firstBounds = outlineBounds(first);
    const secondBounds = outlineBounds(second);
    // One half ends where the other begins.
    expect(Math.max(firstBounds.maxYMm, secondBounds.maxYMm) - Math.min(firstBounds.minYMm, secondBounds.minYMm)).toBe(4000);
    expect(Math.min(firstBounds.maxYMm, secondBounds.maxYMm)).toBe(2000);
  });

  it('splits an L-shaped outline through the notch', () => {
    const { first, second } = splitOutline(L_SHAPE, 'horizontal', 4000);
    expect(outlineAreaMm2(first) + outlineAreaMm2(second)).toBe(outlineAreaMm2(L_SHAPE));
    expect(validateOutline(first).isValid).toBe(true);
    expect(validateOutline(second).isValid).toBe(true);
  });

  it('refuses a split that would leave nothing on one side', () => {
    try {
      splitOutline(RECT, 'horizontal', 0);
      expect.unreachable();
    } catch (error) {
      expect((error as OutlineEditError).code).toBe('SPLIT_EMPTY');
    }
  });

  it('joins two halves back into the outline it split from', () => {
    const { first, second } = splitOutline(RECT, 'horizontal', 2000);
    const joined = joinOutlines(first, second);
    expect(joined).toHaveLength(4);
    expect(outlineAreaMm2(joined)).toBe(outlineAreaMm2(RECT));
    expect(outlinePerimeterMm(joined)).toBe(outlinePerimeterMm(RECT));
  });

  it('joins sections that share only part of an edge, when the result is simple', () => {
    const left: OutlinePoint[] = [
      { xMm: 0, yMm: 0 },
      { xMm: 3000, yMm: 0 },
      { xMm: 3000, yMm: 4000 },
      { xMm: 0, yMm: 4000 },
    ];
    const right: OutlinePoint[] = [
      { xMm: 3000, yMm: 0 },
      { xMm: 6000, yMm: 0 },
      { xMm: 6000, yMm: 4000 },
      { xMm: 3000, yMm: 4000 },
    ];
    expect(outlineAreaMm2(joinOutlines(left, right))).toBe(24_000_000);
  });

  it('refuses to join outlines that do not share a boundary', () => {
    const apart: OutlinePoint[] = [
      { xMm: 10_000, yMm: 0 },
      { xMm: 16_000, yMm: 0 },
      { xMm: 16_000, yMm: 4000 },
      { xMm: 10_000, yMm: 4000 },
    ];
    try {
      joinOutlines(RECT, apart);
      expect.unreachable();
    } catch (error) {
      expect((error as OutlineEditError).code).toBe('NOT_SHARED_EDGE');
    }
  });

  it('refuses to join sections that only overlap', () => {
    const overlapping: OutlinePoint[] = [
      { xMm: 3000, yMm: 0 },
      { xMm: 9000, yMm: 0 },
      { xMm: 9000, yMm: 4000 },
      { xMm: 3000, yMm: 4000 },
    ];
    expect(() => joinOutlines(RECT, overlapping)).toThrow(OutlineEditError);
  });
});
