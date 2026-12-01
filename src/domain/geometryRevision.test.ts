import { describe, expect, it } from 'vitest';
import type { OutlinePoint } from './outline';
import { divideOutline, setPlanePitch, splitPlane, type PlaneDraft } from './roofPlanes';
import {
  GeometryRevisionError,
  acceptRevision,
  buildRevision,
  compareRevisions,
  nextRevisionNumber,
  restoreRevision,
  stampGeometryRevision,
  type GeometryProvenance,
  type GeometryRevision,
} from './geometryRevision';
import { degToMicro } from './units';

const PITCH_225 = degToMicro(22.5);

const RECT: OutlinePoint[] = [
  { xMm: 0, yMm: 0 },
  { xMm: 6000, yMm: 0 },
  { xMm: 6000, yMm: 4000 },
  { xMm: 0, yMm: 4000 },
];

const IMAGERY = {
  source: 'aerial_provider' as const,
  provider: 'Example Aerial Survey',
  capturedAt: '2026-11-02',
  licence: 'measurement_permitted' as const,
  attribution: '© Example Aerial Survey',
  reference: 'synthetic-aerial.jpg',
};

/** Aerial provenance with a declared scale: the ordinary path from the AI proposal. */
const AERIAL: GeometryProvenance = {
  kind: 'aerial',
  imageRef: 'synthetic-aerial.jpg',
  imageWidthPx: 4000,
  imageHeightPx: 3000,
  groundSampleMmPerPx: 100,
  crsEpsg: 7855,
  georeferencing: 'declared_gsd',
  controlPointResidualRm: null,
  aiModels: [
    { name: 'GroundingDINO', version: 'fixture-1.0' },
    { name: 'SAM 2.1', version: 'fixture-1.0' },
  ],
  capturedAt: '2026-11-20T02:00:00.000Z',
  imagery: IMAGERY,
  method: 'Synthetic imagery with a declared 100 mm per pixel scale.',
};

const MANUAL: GeometryProvenance = {
  ...AERIAL,
  kind: 'manual',
  imageRef: null,
  imageWidthPx: null,
  imageHeightPx: null,
  groundSampleMmPerPx: null,
  georeferencing: 'none',
  aiModels: [],
  imagery: null,
  method: 'Entered on site.',
};

function planesFor(outline: OutlinePoint[], extra: Partial<Parameters<typeof divideOutline>[2]> = {}): PlaneDraft[] {
  return divideOutline(outline, 'gable', { pitchMicrodeg: PITCH_225, fall: 'south', ...extra });
}

function draft(
  overrides: Partial<Parameters<typeof buildRevision>[0]> = {},
): Parameters<typeof buildRevision>[0] {
  return {
    id: 'rev-1',
    jobId: 'job-1',
    revision: 1,
    outline: RECT,
    planes: planesFor(RECT),
    provenance: AERIAL,
    operatorEdits: 0,
    createdAt: '2026-11-28T00:00:00.000Z',
    ...overrides,
  };
}

describe('a geometry revision records what was proposed', () => {
  it('measures the outline and the planes it holds', () => {
    const revision = buildRevision(draft());
    expect(revision.metrics.outlineAreaMm2).toBe(24_000_000);
    expect(revision.metrics.perimeterMm).toBe(20_000);
    expect(revision.metrics.planeCount).toBe(2);
    expect(revision.metrics.slopeAreaMm2).toBeGreaterThan(revision.metrics.planAreaMm2);
    expect(revision.state).toBe('DRAFT');
    expect(revision.readiness.state).toBe('READY');
  });

  it('keeps a fingerprint that changes when the geometry changes', () => {
    const plain = buildRevision(draft());
    const steeper = buildRevision(draft({ planes: splitPlane(planesFor(RECT), 'P1', 'vertical', 3000) }));
    expect(plain.fingerprint).toHaveLength(16);
    expect(steeper.fingerprint).not.toBe(plain.fingerprint);
    expect(buildRevision(draft()).fingerprint).toBe(plain.fingerprint);
  });

  it('refuses an outline that is not a closed shape', () => {
    expect(() => buildRevision(draft({ outline: RECT.slice(0, 2) }))).toThrow(GeometryRevisionError);
  });

  it('records what still stops the geometry being calculated', () => {
    const revision = buildRevision(draft({ planes: [] }));
    expect(revision.readiness.state).toBe('BLOCKED');
    expect(revision.readiness.blocking.join(' ')).toContain('no planes');
  });

  it('refuses to accept aerial geometry with no ground scale', () => {
    const unscaled = buildRevision(draft({ provenance: { ...AERIAL, groundSampleMmPerPx: null } }));
    expect(unscaled.readiness.state).toBe('BLOCKED');
    expect(unscaled.readiness.blocking.join(' ')).toContain('ground scale');
    expect(() => acceptRevision([unscaled], unscaled.id, { now: '2026-11-28T01:00:00.000Z', makePlaneId: () => 'p' })).toThrow(
      GeometryRevisionError,
    );
  });

  it('accepts manually entered geometry without imagery, because the frame is already millimetres', () => {
    const revision = buildRevision(draft({ provenance: MANUAL }));
    expect(revision.readiness.state).toBe('READY');
  });
});


describe('aerial geometry carries the licence of the imagery it was traced from', () => {
  it('blocks aerial geometry whose imagery licence was never recorded', () => {
    const revision = buildRevision(draft({ provenance: { ...AERIAL, imagery: null } }));
    expect(revision.readiness.state).toBe('BLOCKED');
    expect(revision.readiness.blocking.join(' ')).toMatch(/licence/i);
    expect(() =>
      acceptRevision([revision], revision.id, { now: '2026-11-28T01:00:00.000Z', makePlaneId: () => 'p' }),
    ).toThrow(GeometryRevisionError);
  });

  it('blocks aerial geometry from imagery whose licence is explicitly unknown', () => {
    const revision = buildRevision(
      draft({ provenance: { ...AERIAL, imagery: { ...IMAGERY, licence: 'unknown' } } }),
    );
    expect(revision.readiness.state).toBe('BLOCKED');
    expect(revision.readiness.blocking.join(' ')).toMatch(/licence is not recorded/i);
  });

  it('measures from imagery licensed for measurement without a licence warning', () => {
    const revision = buildRevision(draft({ provenance: { ...AERIAL, imagery: IMAGERY } }));
    expect(revision.readiness.state).toBe('READY');
    expect(revision.readiness.warnings.join(' ')).not.toMatch(/reference only/i);
    expect(revision.provenance.imagery).toEqual(IMAGERY);
  });

  it('still allows reference-only imagery to be traced, and says every dimension needs confirming', () => {
    const referenceOnly = { ...IMAGERY, licence: 'reference_only' as const };
    const revision = buildRevision(draft({ provenance: { ...AERIAL, imagery: referenceOnly } }));
    expect(revision.readiness.state).toBe('READY');
    expect(revision.readiness.warnings.join(' ')).toMatch(/reference only/i);
  });

  it('does not let a licence stand in for a verified measurement: no control dimensions, no order grade', () => {
    const revision = buildRevision(draft({ provenance: { ...AERIAL, imagery: IMAGERY } }));
    const accepted = acceptRevision([revision], revision.id, {
      now: '2026-11-28T01:00:00.000Z',
      makePlaneId: () => 'p',
    });
    expect(accepted.revisions[0].state).toBe('ACCEPTED');
    // The licence permits measuring; it does not measure anything. The revision records the
    // imagery it came from and nothing about accuracy.
    expect(accepted.revisions[0].provenance.imagery?.licence).toBe('measurement_permitted');
  });
});

describe('revision numbering', () => {
  it('starts at one and never reuses a number', () => {
    expect(nextRevisionNumber([])).toBe(1);
    const first = buildRevision(draft());
    expect(nextRevisionNumber([first])).toBe(2);
    const accepted = acceptRevision([first], first.id, { now: '2026-11-28T01:00:00.000Z', makePlaneId: () => 'p1' });
    expect(nextRevisionNumber(accepted.revisions)).toBe(2);
  });
});

describe('accepting a revision', () => {
  it('marks it accepted and hands the planes to the roof model', () => {
    const revision = buildRevision(draft());
    const ids = ['plane-a', 'plane-b'];
    const { revisions, planes } = acceptRevision([revision], revision.id, {
      now: '2026-11-28T01:00:00.000Z',
      makePlaneId: () => ids.shift()!,
    });
    expect(revisions[0].state).toBe('ACCEPTED');
    expect(revisions[0].acceptedAt).toBe('2026-11-28T01:00:00.000Z');
    expect(planes).toHaveLength(2);
    expect(planes.every((plane) => plane.jobId === 'job-1')).toBe(true);
    expect(planes.map((plane) => plane.ref).sort()).toEqual(['P1', 'P2']);
    // The planes are the model's own geometry, not a second copy of it.
    expect(planes[0].widthMm).toBe(6000);
    expect(planes[0].lengthMm).toBeGreaterThan(0);
  });

  it('leaves the revision list it was given untouched', () => {
    const revision = buildRevision(draft());
    const before = JSON.stringify([revision]);
    acceptRevision([revision], revision.id, { now: '2026-11-28T01:00:00.000Z', makePlaneId: () => 'p' });
    expect(JSON.stringify([revision])).toBe(before);
  });

  it('supersedes the revision it replaces instead of deleting it', () => {
    const first = buildRevision(draft());
    const acceptedFirst = acceptRevision([first], first.id, { now: '2026-11-28T01:00:00.000Z', makePlaneId: () => 'p1' });
    const second = buildRevision(
      draft({ id: 'rev-2', revision: 2, planes: splitPlane(planesFor(RECT), 'P1', 'vertical', 3000) }),
    );
    const acceptedSecond = acceptRevision([...acceptedFirst.revisions, second], 'rev-2', {
      now: '2026-11-28T02:00:00.000Z',
      makePlaneId: () => 'p2',
    });
    const byId = new Map(acceptedSecond.revisions.map((entry) => [entry.id, entry]));
    expect(byId.get('rev-1')!.state).toBe('SUPERSEDED');
    expect(byId.get('rev-1')!.supersededById).toBe('rev-2');
    expect(byId.get('rev-1')!.planes).toEqual(first.planes);
    expect(byId.get('rev-2')!.state).toBe('ACCEPTED');
  });

  it('refuses a revision that is still blocked', () => {
    const blocked = buildRevision(draft({ planes: [] }));
    expect(() => acceptRevision([blocked], blocked.id, { now: 'now', makePlaneId: () => 'p' })).toThrow(GeometryRevisionError);
  });

  it('is idempotent: accepting the same revision again changes nothing', () => {
    const revision = buildRevision(draft());
    const once = acceptRevision([revision], revision.id, { now: '2026-11-28T01:00:00.000Z', makePlaneId: () => 'p1' });
    const twice = acceptRevision(once.revisions, revision.id, { now: '2026-11-28T03:00:00.000Z', makePlaneId: () => 'p2' });
    expect(twice.revisions).toEqual(once.revisions);
    expect(twice.planes).toHaveLength(0);
  });
});

describe('returning to an earlier proposal', () => {
  it('copies a revision into a new draft and leaves the original alone', () => {
    const first = buildRevision(draft());
    const restored = restoreRevision([first], first.id, {
      id: 'rev-restore',
      now: '2026-11-28T04:00:00.000Z',
    });
    expect(restored.id).toBe('rev-restore');
    expect(restored.revision).toBe(2);
    expect(restored.state).toBe('DRAFT');
    expect(restored.outline).toEqual(first.outline);
    expect(restored.provenance.method).toContain('Restored from revision 1');
    expect(first.state).toBe('DRAFT');
  });

  it('compares two revisions by what the operator changed', () => {
    const before = buildRevision(draft());
    const after = buildRevision(
      draft({
        id: 'rev-2',
        revision: 2,
        planes: setPlanePitch(planesFor(RECT), 'P1', degToMicro(35)),
      }),
    );
    const comparison = compareRevisions(before, after);
    expect(comparison.outlineChanged).toBe(false);
    expect(comparison.pitchChangedPlanes).toEqual(['P1']);
    expect(comparison.slopeAreaDeltaMm2).toBeGreaterThan(0);
    expect(comparison.summary.join(' ')).toContain('pitch changed on P1');
  });
});

describe('an accepted revision is the record of what the roof is', () => {
  it('carries the models and the georeferencing that produced it', () => {
    const revision = buildRevision(draft());
    expect(revision.provenance.aiModels.map((model) => model.name)).toEqual(['GroundingDINO', 'SAM 2.1']);
    expect(revision.provenance.groundSampleMmPerPx).toBe(100);
    expect(revision.provenance.crsEpsg).toBe(7855);
  });

  it('keeps the operator’s correction of a derived edge, and who made it', () => {
    const base = buildRevision(draft());
    const rakes = base.features.filter((feature) => feature.kind === 'barge');
    expect(rakes.length).toBeGreaterThan(0);
    const corrected = buildRevision({
      ...draft(),
      featureOverrides: rakes.map((feature) => ({ key: feature.key, kind: 'apron' as const })),
    });
    const apron = corrected.features.find((feature) => feature.key === rakes[0].key)!;
    expect(apron.kind).toBe('apron');
    expect(apron.source).toBe('OPERATOR');
    expect(apron.uncertain).toBe(false);
    expect(corrected.fingerprint).not.toBe(base.fingerprint);
  });

  it('stamps a calculation with the revision it was made from', () => {
    const draftRevision = buildRevision(draft());
    const acceptedRevisionRow = acceptRevision([draftRevision], draftRevision.id, {
      now: '2026-11-28T01:00:00.000Z',
      makePlaneId: () => 'plane-new',
    }).revisions;
    const snapshot = { jobId: 'job-1', totalSheets: 12 };

    expect(stampGeometryRevision(snapshot, acceptedRevisionRow)).toEqual({
      jobId: 'job-1',
      totalSheets: 12,
      geometryRevisionId: draftRevision.id,
    });

    // A snapshot recorded before any revision was accepted names no geometry.
    expect(stampGeometryRevision(snapshot, [draftRevision])).toEqual(snapshot);

    // An existing stamp is kept, even if a later revision has since been accepted.
    const stamped = { ...snapshot, geometryRevisionId: 'older-revision' };
    expect(stampGeometryRevision(stamped, acceptedRevisionRow).geometryRevisionId).toBe('older-revision');
  });

  it('keeps the AI proposal beside the operator’s edit', () => {
    const proposal = planesFor(RECT);
    const revision = buildRevision(
      draft({
        planes: splitPlane(planesFor(RECT), 'P1', 'vertical', 3000),
        aiProposal: { outline: RECT, planes: proposal, models: AERIAL.aiModels },
        operatorEdits: 3,
      }),
    );
    expect(revision.aiProposal?.planes).toHaveLength(2);
    expect(revision.planes).toHaveLength(3);
    expect(revision.operatorEdits).toBe(3);
  });
});
