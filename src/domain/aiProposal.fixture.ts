import type { AnalysisResult } from '@/data/aiService';

/**
 * A synthetic AI response, shaped exactly like the local service's contract.
 *
 * The models are not running here: the numbers below are hand-written so the intake path can be
 * tested. Nothing in this file is inference, and nothing in it describes a real roof.
 */
export const SYNTHETIC_ANALYSIS: AnalysisResult = {
  status: 'PROPOSED',
  jobId: 'job-synthetic',
  candidates: [
    {
      id: 'roof-1',
      kind: 'roof',
      score: 0.82,
      box: [100, 200, 600, 400],
      label: 'Roof section 1',
      parentId: null,
      areaPx: 240_000,
      outline: [
        [100, 200],
        [700, 200],
        [700, 600],
        [100, 600],
      ],
      uncertain: false,
    },
    {
      id: 'roof-2',
      kind: 'roof',
      score: 0.55,
      box: [900, 200, 400, 300],
      label: 'Roof section 2 (partly obscured)',
      parentId: null,
      areaPx: 120_000,
      outline: [
        [900, 200],
        [1300, 200],
        [1300, 500],
        [900, 500],
      ],
      uncertain: true,
    },
    {
      id: 'roof-null',
      kind: 'building',
      score: 0.4,
      box: [1500, 200, 400, 300],
      label: 'Building with no segmented roof',
      parentId: null,
      areaPx: null,
      outline: null,
      uncertain: true,
    },
  ],
  features: [
    { id: 'f-1', candidateId: 'roof-1', kind: 'ridge', points: [[400, 200]], confidence: 0.7 },
    { id: 'f-2', candidateId: 'roof-1', kind: 'eave', points: [[100, 600]], confidence: 0.6 },
  ],
  planes: [],
  provenance: [
    { kind: 'detector', name: 'GroundingDINO', version: 'fixture-1.0' },
    { kind: 'segmenter', name: 'SAM 2.1', version: 'fixture-1.0' },
    { kind: 'vision', name: 'Qwen3-VL-8B-Instruct', version: 'fixture-1.0' },
  ],
  warnings: ['Synthetic fixture, not model output.'],
  image: {
    widthPx: 4000,
    heightPx: 3000,
    source: 'synthetic-aerial.jpg',
    groundSampleMmPerPx: 100,
    crsEpsg: 7855,
  },
};

/** The same roof, with two plane proposals that tile it: a gable split down the middle. */
export const SYNTHETIC_ANALYSIS_WITH_PLANES: AnalysisResult = {
  ...SYNTHETIC_ANALYSIS,
  planes: [
    {
      id: 'plane-1',
      candidateId: 'roof-1',
      outline: [
        [100, 200],
        [700, 200],
        [700, 400],
        [100, 400],
      ],
      fall: 'south',
    },
    {
      id: 'plane-2',
      candidateId: 'roof-1',
      outline: [
        [100, 400],
        [700, 400],
        [700, 600],
        [100, 600],
      ],
      fall: 'north',
    },
  ],
};
