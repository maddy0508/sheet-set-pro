import { describe, expect, it } from 'vitest';
import type { OutlinePoint } from '@/domain/outline';
import type { PlaneDraft } from '@/domain/roofPlanes';
import {
  fitPlot,
  hitEdge,
  hitPlane,
  hitVertex,
  planToScreen,
  screenToPlan,
  snapToGrid,
  fallArrow,
  planeLabel,
  plotBounds,
  vertexHandles,
  geometrySummary,
  revisionSummary,
} from './outlineView';

const OUTLINE: OutlinePoint[] = [
  { xMm: 0, yMm: 0 },
  { xMm: 6000, yMm: 0 },
  { xMm: 6000, yMm: 4000 },
  { xMm: 0, yMm: 4000 },
];

const PLANES: PlaneDraft[] = [
  {
    id: 'P1',
    boundary: [
      { xMm: 0, yMm: 0 },
      { xMm: 6000, yMm: 0 },
      { xMm: 6000, yMm: 2000 },
      { xMm: 0, yMm: 2000 },
    ],
    pitchMicrodeg: 22_500_000,
    fall: 'north',
    source: 'DERIVED',
    uncertain: false,
  },
  {
    id: 'P2',
    boundary: [
      { xMm: 0, yMm: 2000 },
      { xMm: 6000, yMm: 2000 },
      { xMm: 6000, yMm: 4000 },
      { xMm: 0, yMm: 4000 },
    ],
    pitchMicrodeg: 22_500_000,
    fall: 'south',
    source: 'DERIVED',
    uncertain: false,
  },
];

describe('plotting the roof on screen', () => {
  it('fits the outline inside the canvas with padding', () => {
    const plot = fitPlot(OUTLINE, { width: 800, height: 480 }, 40);
    const topLeft = planToScreen({ xMm: 0, yMm: 0 }, plot);
    const bottomRight = planToScreen({ xMm: 6000, yMm: 4000 }, plot);
    expect(topLeft.x).toBeGreaterThanOrEqual(40);
    expect(topLeft.y).toBeGreaterThanOrEqual(40);
    expect(bottomRight.x).toBeLessThanOrEqual(760);
    expect(bottomRight.y).toBeLessThanOrEqual(440);
    // The plan's y axis points south, so it points down the screen.
    expect(bottomRight.y).toBeGreaterThan(topLeft.y);
  });

  it('round-trips a point between plan and screen', () => {
    const plot = fitPlot(OUTLINE, { width: 800, height: 480 }, 40);
    const back = screenToPlan(planToScreen({ xMm: 1234, yMm: 2345 }, plot), plot);
    expect(Math.abs(back.xMm - 1234)).toBeLessThan(2);
    expect(Math.abs(back.yMm - 2345)).toBeLessThan(2);
  });

  it('gives an empty roof a usable plot rather than dividing by zero', () => {
    const plot = fitPlot([], { width: 400, height: 300 }, 20);
    expect(Number.isFinite(plot.scale)).toBe(true);
    expect(plot.scale).toBeGreaterThan(0);
    expect(plotBounds([])).toEqual({ minXMm: 0, minYMm: 0, maxXMm: 1, maxYMm: 1 });
  });

  it('snaps a dragged corner to the grid', () => {
    expect(snapToGrid({ xMm: 1234, yMm: 5678 }, 100)).toEqual({ xMm: 1200, yMm: 5700 });
    expect(snapToGrid({ xMm: 1234, yMm: 5678 }, 0)).toEqual({ xMm: 1234, yMm: 5678 });
  });
});

describe('picking things on the canvas', () => {
  const plot = fitPlot(OUTLINE, { width: 800, height: 480 }, 40);

  it('finds a corner under the pointer', () => {
    const screen = planToScreen(OUTLINE[2], plot);
    expect(hitVertex(OUTLINE, { x: screen.x + 2, y: screen.y - 2 }, plot, 10)).toBe(2);
    expect(hitVertex(OUTLINE, { x: screen.x + 60, y: screen.y }, plot, 10)).toBeNull();
  });

  it('finds an edge under the pointer, including the closing edge', () => {
    const plot2 = fitPlot(OUTLINE, { width: 800, height: 480 }, 40);
    const midTop = planToScreen({ xMm: 3000, yMm: 0 }, plot2);
    expect(hitEdge(OUTLINE, { x: midTop.x, y: midTop.y + 3 }, plot2, 10)).toBe(0);
    const midLeft = planToScreen({ xMm: 0, yMm: 2000 }, plot2);
    expect(hitEdge(OUTLINE, { x: midLeft.x + 2, y: midLeft.y }, plot2, 10)).toBe(3);
    expect(hitEdge(OUTLINE, { x: midTop.x, y: midTop.y + 80 }, plot2, 10)).toBeNull();
  });

  it('finds the plane under the pointer', () => {
    const north = planToScreen({ xMm: 3000, yMm: 1000 }, plot);
    const south = planToScreen({ xMm: 3000, yMm: 3000 }, plot);
    expect(hitPlane(PLANES, north, plot)).toBe('P1');
    expect(hitPlane(PLANES, south, plot)).toBe('P2');
    expect(hitPlane(PLANES, { x: 5, y: 5 }, plot)).toBeNull();
  });

  it('puts a handle on every corner', () => {
    const handles = vertexHandles(OUTLINE, plot);
    expect(handles).toHaveLength(4);
    expect(handles[1].index).toBe(1);
    expect(handles[1].x).toBeGreaterThan(handles[0].x);
  });
});

describe('drawing the direction of flow', () => {
  it('points a south-falling plane down the screen and labels its pitch', () => {
    const arrow = fallArrow(PLANES[1]);
    expect(arrow.to.yMm).toBeGreaterThan(arrow.from.yMm);
    const label = planeLabel(PLANES[1]);
    expect(label.pitchDeg).toBe('22.5');
    expect(label.fall).toBe('south');
    expect(label.areaM2).toBe('12.00');
  });

  it('points a north-falling plane up the screen', () => {
    const arrow = fallArrow(PLANES[0]);
    expect(arrow.to.yMm).toBeLessThan(arrow.from.yMm);
  });
});

describe('summaries the operator reads', () => {
  it('summarises the geometry in the units a roofer uses', () => {
    const summary = geometrySummary(OUTLINE, PLANES);
    expect(summary.planAreaM2).toBe('24.00');
    expect(summary.roofAreaM2).toBe('25.98');
    expect(summary.perimeterM).toBe('20.00');
    expect(summary.planeCount).toBe('2');
    expect(summary.pitch).toBe('22.5°');
  });

  it('says so when there is no geometry yet', () => {
    const summary = geometrySummary([], []);
    expect(summary.planAreaM2).toBe('—');
    expect(summary.pitch).toBe('—');
  });

  it('describes a revision without leaking implementation detail', () => {
    const summary = revisionSummary([
      {
        id: 'r1',
        jobId: 'j1',
        revision: 3,
        state: 'ACCEPTED',
        outline: OUTLINE,
        planes: PLANES,
        features: [],
        metrics: {
          outlineAreaMm2: 24_000_000,
          perimeterMm: 20_000,
          planAreaMm2: 24_000_000,
          slopeAreaMm2: 26_000_000,
          planeCount: 2,
          minPitchMicrodeg: 22_500_000,
          maxPitchMicrodeg: 22_500_000,
        },
        readiness: { state: 'READY', blocking: [], warnings: [] },
        provenance: {
          kind: 'manual',
          imageRef: null,
          imageWidthPx: null,
          imageHeightPx: null,
          groundSampleMmPerPx: null,
          crsEpsg: null,
          georeferencing: 'none',
          controlPointResidualRm: null,
          aiModels: [],
          capturedAt: null,
          imagery: null,
          method: 'Entered on site.',
        },
        aiProposal: null,
        operatorEdits: 2,
        fingerprint: 'abc',
        createdAt: '2026-11-28T00:00:00.000Z',
        acceptedAt: '2026-11-28T01:00:00.000Z',
        supersededById: null,
      },
    ]);
    expect(summary).toHaveLength(1);
    expect(summary[0].title).toBe('Revision 3');
    expect(summary[0].detail).toContain('accepted');
    expect(summary[0].detail).toContain('26.00 m²');
  });
});

describe('a revision that came from imagery says which imagery', () => {
  const base = {
    id: 'r2',
    jobId: 'j1',
    revision: 4,
    state: 'DRAFT' as const,
    outline: OUTLINE,
    planes: PLANES,
    features: [],
    metrics: {
      outlineAreaMm2: 24_000_000,
      perimeterMm: 20_000,
      planAreaMm2: 24_000_000,
      slopeAreaMm2: 26_000_000,
      planeCount: 2,
      minPitchMicrodeg: 22_500_000,
      maxPitchMicrodeg: 22_500_000,
    },
    readiness: { state: 'READY' as const, blocking: [], warnings: [] },
    aiProposal: null,
    operatorEdits: 0,
    fingerprint: 'abc',
    createdAt: '2026-11-28T00:00:00.000Z',
    acceptedAt: null,
    supersededById: null,
  };

  it('names the source, the capture date and the licence', () => {
    const [row] = revisionSummary([
      {
        ...base,
        provenance: {
          kind: 'aerial',
          imageRef: 'nearmap.jpg',
          imageWidthPx: 4000,
          imageHeightPx: 3000,
          groundSampleMmPerPx: 100,
          crsEpsg: 7855,
          georeferencing: 'declared_gsd',
          controlPointResidualRm: null,
          aiModels: [],
          capturedAt: '2026-10-14',
          imagery: {
            source: 'aerial_provider',
            provider: 'Nearmap',
            capturedAt: '2026-10-14',
            licence: 'measurement_permitted',
            attribution: '© Nearmap Ltd',
            reference: 'nearmap.jpg',
          },
          method: 'AI roof outline from calibrated imagery.',
        },
      },
    ]);
    expect(row.detail).toContain('Nearmap, captured 2026-10-14, licensed for measurement');
  });

  it('says nothing about imagery for geometry entered on site', () => {
    const [row] = revisionSummary([
      {
        ...base,
        provenance: {
          kind: 'manual',
          imageRef: null,
          imageWidthPx: null,
          imageHeightPx: null,
          groundSampleMmPerPx: null,
          crsEpsg: null,
          georeferencing: 'none',
          controlPointResidualRm: null,
          aiModels: [],
          capturedAt: null,
          imagery: null,
          method: 'Entered on site.',
        },
      },
    ]);
    expect(row.detail).not.toContain('No imagery recorded');
  });
});
