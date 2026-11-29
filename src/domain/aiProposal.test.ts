import { describe, expect, it } from 'vitest';
import { SYNTHETIC_ANALYSIS, SYNTHETIC_ANALYSIS_WITH_PLANES } from './aiProposal.fixture';
import { proposeGeometry } from './aiProposal';
import { outlineAreaMm2 } from './outline';
import { planePlanAreaMm2 } from './roofPlanes';
import { transformFromDeclaredGsd } from './geo';
import { degToMicro } from './units';

const TRANSFORM = transformFromDeclaredGsd(100);
const PITCH = degToMicro(22.5);

describe('turning an AI analysis into a roof proposal', () => {
  it('converts the chosen outline from pixels to millimetres through the calibration', () => {
    const proposal = proposeGeometry({
      analysis: SYNTHETIC_ANALYSIS,
      candidateId: 'roof-1',
      transform: TRANSFORM,
      pitchMicrodeg: PITCH,
      fall: 'south',
    });
    expect(proposal.blockers).toEqual([]);
    // 600 x 400 pixels at 100 mm per pixel is 60 m x 40 m: a fixture, not a house.
    expect(outlineAreaMm2(proposal.outline!)).toBe(60_000 * 40_000);
    expect(proposal.outline![0]).toEqual({ xMm: 0, yMm: 0 });
  });

  it('has no outline to measure when the imagery is not calibrated', () => {
    const proposal = proposeGeometry({
      analysis: SYNTHETIC_ANALYSIS,
      candidateId: 'roof-1',
      transform: null,
      pitchMicrodeg: PITCH,
      fall: 'south',
    });
    expect(proposal.outline).toBeNull();
    expect(proposal.blockers.map((blocker) => blocker.code)).toContain('NO_SCALE');
    expect(proposal.blockers[0].message).toContain('ground scale');
  });

  it('says which candidate is missing rather than guessing one', () => {
    const proposal = proposeGeometry({
      analysis: SYNTHETIC_ANALYSIS,
      candidateId: 'roof-missing',
      transform: TRANSFORM,
      pitchMicrodeg: PITCH,
      fall: 'south',
    });
    expect(proposal.blockers.map((blocker) => blocker.code)).toContain('NO_CANDIDATE');
  });

  it('refuses to make planes from a candidate the segmenter did not outline', () => {
    const proposal = proposeGeometry({
      analysis: SYNTHETIC_ANALYSIS,
      candidateId: 'roof-null',
      transform: TRANSFORM,
      pitchMicrodeg: PITCH,
      fall: 'south',
    });
    expect(proposal.blockers.map((blocker) => blocker.code)).toContain('NO_OUTLINE');
    expect(proposal.outline).toBeNull();
  });

  it('does not invent a pitch: without one it reports the gap', () => {
    const proposal = proposeGeometry({
      analysis: SYNTHETIC_ANALYSIS,
      candidateId: 'roof-1',
      transform: TRANSFORM,
      pitchMicrodeg: null,
      fall: 'south',
    });
    expect(proposal.outline).not.toBeNull();
    expect(proposal.blockers.map((blocker) => blocker.code)).toContain('NO_PITCH');
    expect(proposal.planes).toEqual([]);
  });

  it('marks a plane the AI was not sure about', () => {
    const proposal = proposeGeometry({
      analysis: SYNTHETIC_ANALYSIS,
      candidateId: 'roof-2',
      transform: TRANSFORM,
      pitchMicrodeg: PITCH,
      fall: 'south',
    });
    expect(proposal.planes).toHaveLength(1);
    expect(proposal.planes[0].uncertain).toBe(true);
    expect(proposal.warnings.join(' ')).toContain('uncertain');
  });

  it('divides the outline with the strategy the operator picked', () => {
    const proposal = proposeGeometry({
      analysis: SYNTHETIC_ANALYSIS,
      candidateId: 'roof-1',
      transform: TRANSFORM,
      pitchMicrodeg: PITCH,
      fall: 'south',
      strategy: 'gable',
    });
    expect(proposal.planes).toHaveLength(2);
    expect(proposal.planes.reduce((sum, plane) => sum + planePlanAreaMm2(plane), 0)).toBe(60_000 * 40_000);
  });

  it('uses the plane proposals the AI made when they tile the outline', () => {
    const proposal = proposeGeometry({
      analysis: SYNTHETIC_ANALYSIS_WITH_PLANES,
      candidateId: 'roof-1',
      transform: TRANSFORM,
      pitchMicrodeg: PITCH,
      fall: 'south',
    });
    expect(proposal.blockers).toEqual([]);
    expect(proposal.planes).toHaveLength(2);
    expect(proposal.planes.every((plane) => plane.source === 'AI')).toBe(true);
    expect(proposal.planes.map((plane) => plane.fall).sort()).toEqual(['north', 'south']);
  });

  it('falls back to one plane when the AI segments do not add up', () => {
    const broken = {
      ...SYNTHETIC_ANALYSIS_WITH_PLANES,
      planes: [{ id: 'plane-1', candidateId: 'roof-1', outline: [[100, 200], [400, 200], [400, 400], [100, 400]] }],
    };
    const proposal = proposeGeometry({
      analysis: broken,
      candidateId: 'roof-1',
      transform: TRANSFORM,
      pitchMicrodeg: PITCH,
      fall: 'south',
    });
    expect(proposal.planes).toHaveLength(1);
    expect(proposal.warnings.join(' ')).toContain('did not cover');
  });

  it('records the models and the georeferencing the proposal came from', () => {
    const proposal = proposeGeometry({
      analysis: SYNTHETIC_ANALYSIS,
      candidateId: 'roof-1',
      transform: TRANSFORM,
      pitchMicrodeg: PITCH,
      fall: 'south',
    });
    expect(proposal.provenance.kind).toBe('aerial');
    expect(proposal.provenance.aiModels.map((model) => model.name)).toContain('SAM 2.1');
    expect(proposal.provenance.groundSampleMmPerPx).toBe(100);
    expect(proposal.provenance.crsEpsg).toBe(7855);
    expect(proposal.provenance.imageRef).toBe('synthetic-aerial.jpg');
  });

  it('carries the imagery record into the provenance, with its capture date', () => {
    const imagery = {
      source: 'aerial_provider' as const,
      provider: 'Nearmap',
      capturedAt: '2026-10-14',
      licence: 'measurement_permitted' as const,
      attribution: '© Nearmap Ltd',
      reference: 'synthetic-aerial.jpg',
    };
    const proposal = proposeGeometry({
      analysis: SYNTHETIC_ANALYSIS,
      candidateId: 'roof-1',
      transform: TRANSFORM,
      pitchMicrodeg: PITCH,
      fall: 'south',
      imagery,
    });
    expect(proposal.provenance.imagery).toEqual(imagery);
    expect(proposal.provenance.capturedAt).toBe('2026-10-14');
  });

  it('records no imagery when the operator has not said where the image came from', () => {
    const proposal = proposeGeometry({
      analysis: SYNTHETIC_ANALYSIS,
      candidateId: 'roof-1',
      transform: TRANSFORM,
      pitchMicrodeg: PITCH,
      fall: 'south',
    });
    expect(proposal.provenance.imagery).toBeNull();
    expect(proposal.provenance.capturedAt).toBeNull();
  });

  it('never presents an uncalibrated proposal as a measured roof', () => {
    const proposal = proposeGeometry({
      analysis: SYNTHETIC_ANALYSIS,
      candidateId: 'roof-1',
      transform: null,
      pitchMicrodeg: PITCH,
      fall: 'south',
    });
    expect(proposal.provenance.groundSampleMmPerPx).toBeNull();
    expect(proposal.provenance.georeferencing).toBe('none');
  });
});
