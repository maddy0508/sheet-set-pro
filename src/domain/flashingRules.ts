/**
 * Flashing quantities and their lap allowances.
 *
 * Every flashing run starts as a measured or geometry-derived length. A lap allowance is a
 * separate, named rule on top of it, because a lap is a property of the capping section and
 * the joint spacing, not of the roof. Applying one blanket percentage to every category is
 * the mistake this module refuses to make: only the ridge has a trade figure behind it here,
 * and the rest are reported as unconfirmed rather than quietly inflated.
 *
 * `STRAIGHT_RUN` quantities are lineal metres of installed run. The BOM converts them to
 * metres; nothing else in the engine needs to know how a lap was reached.
 */
import type { FlashingKind } from './types';
import { hipFactorMicro, slopeLengthMm } from './pitch';
import { mulDivRound } from './units';

/** The rule set this module implements. Recorded with every calculation. */
export const FLASHING_RULE_VERSION = 'ssp-flashing-1.0.0';

export type LapBasis = 'TRADE_STANDARD' | 'UNCONFIRMED' | 'NOT_APPLICABLE';

export type FlashingRule = {
  kind: FlashingKind;
  /** Lap allowance in basis points of the base run, or null where no rule is established. */
  allowanceBp: number | null;
  basis: LapBasis;
  note: string;
};

/**
 * The rules, stated once. A product or supplier rule that contradicts one of these should
 * supersede it with its own version rather than editing the numbers in place.
 */
export const FLASHING_RULES: Record<FlashingKind, FlashingRule> = {
  ridge: {
    kind: 'ridge',
    allowanceBp: 500,
    basis: 'TRADE_STANDARD',
    note: 'Ridge capping takes a 5% lap allowance, the figure the Stramit method uses.',
  },
  hip: {
    kind: 'hip',
    allowanceBp: null,
    basis: 'UNCONFIRMED',
    note: 'Hip capping is quoted as the measured run. The lap depends on the capping length and the joint positions, so it is kept separate until the supplier confirms it.',
  },
  valley: {
    kind: 'valley',
    allowanceBp: null,
    basis: 'UNCONFIRMED',
    note: 'No lap rule is established for valley flashing. Confirm whether the valley is one piece or jointed before adding an allowance.',
  },
  barge: {
    kind: 'barge',
    allowanceBp: null,
    basis: 'UNCONFIRMED',
    note: 'No lap rule is established for barge capping. A barge is usually run in one piece per rake, so a blanket 5% would over-order.',
  },
  apron: {
    kind: 'apron',
    allowanceBp: null,
    basis: 'UNCONFIRMED',
    note: 'No lap rule is established for apron flashing. Confirm the joint positions before adding an allowance.',
  },
  box_gutter: {
    kind: 'box_gutter',
    allowanceBp: null,
    basis: 'UNCONFIRMED',
    note: 'No lap rule is established for box gutter. It is set out by the plumber and joined by the gutter run, not by a percentage.',
  },
  eave: {
    kind: 'eave',
    allowanceBp: null,
    basis: 'UNCONFIRMED',
    note: 'No lap rule is established for eave flashing. Confirm the section and joint spacing before adding an allowance.',
  },
};

export type FlashingQuantity = {
  kind: FlashingKind;
  /** Measured or geometry-derived run, before any lap. */
  baseMm: number;
  allowanceBp: number | null;
  /** Base x allowance, zero where no rule is established. */
  lapMm: number;
  /** Base plus lap: what is ordered. */
  totalMm: number;
  basis: LapBasis;
  note: string;
  ruleVersion: string;
};

/** Apply the rule for one flashing kind to a run. Lap and base stay separable. */
export function calculateFlashing(kind: FlashingKind, baseMm: number): FlashingQuantity {
  const rule = FLASHING_RULES[kind];
  const base = Number.isFinite(baseMm) && baseMm > 0 ? Math.round(baseMm) : 0;
  const lapMm = rule.allowanceBp === null ? 0 : mulDivRound(base, rule.allowanceBp, 10_000);
  return {
    kind,
    baseMm: base,
    allowanceBp: rule.allowanceBp,
    lapMm,
    totalMm: base + lapMm,
    basis: rule.basis,
    note: rule.note,
    ruleVersion: FLASHING_RULE_VERSION,
  };
}

/** Every flashing run on a job, with its own lap treatment. */
export function calculateFlashingSet(runs: { kind: FlashingKind; lengthMm: number }[]): FlashingQuantity[] {
  return runs.map((run) => calculateFlashing(run.kind, run.lengthMm));
}

/**
 * `ridge capping = ridge length x 1.05`, where the ridge of a rectangular hip roof is the
 * building length less the building width.
 */
export function stramitRidgeMm(buildingLengthMm: number, buildingWidthMm: number): number {
  const ridge = Math.max(0, buildingLengthMm - buildingWidthMm);
  return calculateFlashing('ridge', ridge).totalMm;
}

/**
 * `hip capping = (horizontal half-span + overhang) x hip factor x number of hips`.
 *
 * The overhang is added on plan, before the factor, for the same reason a sheet length is:
 * the capping runs to the corner of the gutter, not to the fascia.
 */
export function stramitHipMm(params: {
  halfSpanMm: number;
  overhangMm: number;
  pitchMicrodeg: number;
  hips: number;
}): number {
  const { halfSpanMm, overhangMm, pitchMicrodeg, hips } = params;
  const span = Math.max(0, Math.round(halfSpanMm + overhangMm));
  return mulDivRound(span, hipFactorMicro(pitchMicrodeg), 1_000_000) * Math.max(0, Math.round(hips));
}

/** A manual figure set against the model's own geometry, with the difference in words. */
export type ManualCheck = {
  name: string;
  formula: string;
  manualMm: number;
  geometryMm: number;
  differenceMm: number;
  applicable: boolean;
  note: string;
};

export type StramitCheckInput = {
  /** Ridge run the model found, before lap. */
  ridgeRunMm: number;
  /** Hip run the model found, before lap. */
  hipRunMm: number;
  hipCount: number;
  /** Building length as measured at the fascia, before the gutter overhang. */
  buildingLengthMm: number;
  /** Building width as measured at the fascia: twice the run of the hip-end planes. */
  buildingWidthMm: number;
  overhangMm: number;
  pitchMicrodeg: number;
  /** True only when the roof is a rectangular hipped roof at one pitch. */
  rectangularHip: boolean;
};

export const MANUAL_CHECK_TOLERANCE_MM = 2;

/**
 * The Stramit manual figures beside the geometry, so an operator can see whether the app
 * agrees with their hand calculation. When the roof does not satisfy the manual's
 * assumptions the manual figure is withheld rather than forced onto the roof.
 */
export function stramitChecks(input: StramitCheckInput): ManualCheck[] {
  const ridgeManual = Math.max(0, input.buildingLengthMm - input.buildingWidthMm);
  const ridgeWithLap = calculateFlashing('ridge', ridgeManual).totalMm;
  const hipManual = stramitHipMm({
    halfSpanMm: input.buildingWidthMm / 2,
    overhangMm: input.overhangMm,
    pitchMicrodeg: input.pitchMicrodeg,
    hips: input.hipCount,
  });
  const ridgeGeometry = calculateFlashing('ridge', input.ridgeRunMm).totalMm;

  return [
    {
      name: 'Ridge capping',
      formula: `(${mm(input.buildingLengthMm)} − ${mm(input.buildingWidthMm)}) × 1.05`,
      manualMm: ridgeWithLap,
      geometryMm: ridgeGeometry,
      differenceMm: ridgeGeometry - ridgeWithLap,
      applicable: input.rectangularHip,
      note: input.rectangularHip
        ? 'The ridge of a rectangular hipped roof is the building length less the building width.'
        : 'This roof is not a rectangular hipped roof, so the manual ridge formula does not describe it. The geometry run is the quantity.',
    },
    {
      name: 'Hip capping',
      formula: `(${mm(input.buildingWidthMm / 2)} + ${mm(input.overhangMm)}) × ${(hipFactorMicro(input.pitchMicrodeg) / 1_000_000).toFixed(3)} × ${input.hipCount}`,
      manualMm: hipManual,
      geometryMm: input.hipRunMm,
      differenceMm: input.hipRunMm - hipManual,
      applicable: input.rectangularHip,
      note: input.rectangularHip
        ? 'Four hips at one pitch: the manual formula and the 3D edge lengths should agree.'
        : `The model found ${input.hipCount} hip${input.hipCount === 1 ? '' : 's'} at the pitches measured, so its own edge lengths are the quantity.`,
    },
  ];
}

function mm(value: number): string {
  return `${Math.round(value)} mm`;
}

/** Sheet length for a horizontal run: `(run + overhang) x slope factor`, for the record. */
export function stramitSheetLengthMm(runMm: number, overhangMm: number, pitchMicrodeg: number): number {
  return slopeLengthMm(runMm + overhangMm, pitchMicrodeg);
}

/** Roof area for an adjusted plan area: `plan area x slope factor`. */
export function stramitRoofAreaMm2(planAreaMm2: number, pitchMicrodeg: number): number {
  return slopeLengthMm(planAreaMm2, pitchMicrodeg);
}
