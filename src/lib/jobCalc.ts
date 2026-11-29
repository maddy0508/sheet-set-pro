import type { CatalogueProfile, Flashing, Job, Measurement, Plane } from '@/data/types';
import type { RoofModel } from '@/domain/roof3d';
import { asRoofPlane, buildRoofModel } from '@/domain/roof3d';
import type { CatalogueContext } from '@/domain/validation';
import { EMPTY_CATALOGUE, orderGradeBlockers, validateRoof } from '@/domain/validation';
import type { MaterialProfile } from '@/domain/material';
import { buildBom } from '@/domain/material';
import type { LayoutResult } from '@/domain/layout';
import { LAYOUT_RULE_VERSION, computeLayout } from '@/domain/layout';
import { degToMicro } from '@/domain/units';
import { DEFAULT_GUTTER_OVERHANG_MM, planesWithOverhang, resolveOverhangMm } from '@/domain/overhang';
import { checkRelease, type ReleaseInputs } from '@/domain/release';
import type { ApprovalState } from '@/domain/approval';
import { evaluateApproval } from '@/domain/approval';
export { DEFAULT_GUTTER_OVERHANG_MM, resolveOverhangMm, planesWithOverhang };

export function profileToContext(profile: CatalogueProfile | null): CatalogueContext {
  if (!profile) return EMPTY_CATALOGUE;
  return {
    effectiveCoverMm: profile.effectiveCoverMm,
    minPitchMicrodeg: profile.minPitchDeg === null ? null : degToMicro(profile.minPitchDeg),
    maxLengthMm: profile.maxLengthMm,
    hasLapRule: profile.lapLongitudinalMm !== null && profile.lapTransverseMm !== null,
    verificationState: profile.verificationState,
    sourceType: profile.sourceType,
  };
}

export function profileToMaterial(profile: CatalogueProfile | null): MaterialProfile {
  const base = profile?.sheetPriceCentsPerM ?? null;
  const derive = (factor: number) => (base === null ? null : Math.round(base * factor));
  return {
    id: profile?.id ?? 'none',
    name: profile?.name ?? 'No product selected',
    manufacturer: profile?.manufacturer ?? '—',
    effectiveCoverMm: profile?.effectiveCoverMm ?? null,
    minPitchMicrodeg:
      profile?.minPitchDeg === null || profile?.minPitchDeg === undefined ? null : degToMicro(profile.minPitchDeg),
    maxLengthMm: profile?.maxLengthMm ?? null,
    lapLongitudinalMm: profile?.lapLongitudinalMm ?? null,
    lapTransverseMm: profile?.lapTransverseMm ?? null,
    sheetPriceCentsPerM: base,
    fixingPerSheet: profile?.fixingPerSheet ?? null,
    flashingPriceCentsPerM: {
      ridge: derive(1.6),
      hip: derive(1.6),
      valley: derive(1.9),
      barge: derive(1.6),
      apron: derive(1.5),
      box_gutter: derive(2.4),
      eave: derive(1.4),
    },
    priceBasis: profile?.priceBasis ?? 'SYNTHETIC',
  };
}

export type JobComputation = {
  issues: ReturnType<typeof validateRoof>;
  blockingCount: number;
  layout: LayoutResult;
  bom: ReturnType<typeof buildBom>;
  /** Sheeted area on the slope: adjusted plan area x slope factor, per plane. */
  areaMm2: number;
  /** Plan area of the sheeted surface, overhang included. */
  planAreaMm2: number;
  /** The roof model every output reads, including the overhang. */
  model: RoofModel;
  /** The planes the calculation ran on, with their overhang resolved. */
  planes: Plane[];
  /** Gutter overhang the job applies where a plane does not state its own. */
  gutterOverhangMm: number;
  ruleVersion: string;
  verifiedControlDimensions: number;
  orderBlockers: string[];
  approval: ApprovalState;
};

export function computeJob(params: {
  job: Job;
  planes: Plane[];
  flashings: Flashing[];
  measurements: Measurement[];
  profile: CatalogueProfile | null;
  /** The calculation-versus-geometry relationship release will be judged on. */
  release: ReleaseInputs;
}): JobComputation {
  const { job, planes, flashings, measurements, profile, release } = params;
  const context = profileToContext(profile);
  const gutterOverhangMm = job.gutterOverhangMm ?? DEFAULT_GUTTER_OVERHANG_MM;
  const sheeted = planesWithOverhang(planes, gutterOverhangMm);
  const model = buildRoofModel(sheeted.map(asRoofPlane));
  const issues = validateRoof(sheeted, context);
  const layout = computeLayout(sheeted, {
    effectiveCoverMm: context.effectiveCoverMm,
    maxLengthMm: context.maxLengthMm,
    lapTransverseMm: profile?.lapTransverseMm ?? 0,
    topAllowanceMm: 0,
  });
  const bom = buildBom({
    planes: sheeted,
    layout,
    flashings: flashings.map((f) => ({ kind: f.kind, lengthMm: f.lengthMm })),
    profile: profileToMaterial(profile),
  });
  const verifiedControlDimensions = measurements.filter(
    (m) => m.isActive && m.kind === 'control_dimension' && m.grade === 'ORDER_GRADE',
  ).length;
  const approval = evaluateApproval(job, planes);
  const approvalCurrent = approval.state === 'CURRENT';

  return {
    issues,
    blockingCount: issues.filter((i) => i.severity === 'blocking').length,
    layout,
    bom,
    areaMm2: model.slopeAreaMm2,
    planAreaMm2: model.planAreaMm2,
    model,
    planes: sheeted,
    gutterOverhangMm,
    ruleVersion: LAYOUT_RULE_VERSION,
    verifiedControlDimensions,
    orderBlockers: [
      ...orderGradeBlockers(
        planes,
        context,
        verifiedControlDimensions,
        approvalCurrent,
        approvalCurrent ? undefined : approval.reason,
      ),
      ...(release ? checkRelease(release).blockers : []),
    ],
    approval,
  };
}
