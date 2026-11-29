import type { CatalogueProfile, Company, Customer, Job } from '@/data/types';
import type { BomResult } from '@/domain/material';
import type { LayoutResult } from '@/domain/layout';
import type { BomCategory, SourceType } from '@/domain/types';
import { fingerprint } from '@/domain/units';

/**
 * The material order a supplier receives.
 *
 * It is built from the bill of materials, never from the screens: the lines, the product
 * specification and the calculation revision are copied across, so what the supplier is
 * asked to cut is exactly what was calculated. Three states are kept apart, because they
 * ask different things of the operator: the manufacturing gate has failed (do not cut),
 * the gate has passed but the order is missing details (do not send yet), or both are
 * settled (issue it).
 */

export type SupplierLineKind = BomCategory;

/** The order state is derived from the conditions; nothing sets it by hand. */
export type SupplierOrderState = 'READY' | 'DETAILS_INCOMPLETE' | 'NOT_FOR_MANUFACTURE';

export type SupplierOrderLine = {
  key: string;
  kind: SupplierLineKind;
  item: string;
  detail: string[];
  /** Cut length in whole millimetres for a sheet; null for anything else. */
  lengthMm: number | null;
  /** Lineal run in whole millimetres for an item measured in metres; null otherwise. */
  totalLengthMm: number | null;
  /** The BOM quantity in millionths of `unit`. Authoritative: the calculation's own value. */
  quantityMicro: number;
  /** `quantityMicro` written exactly: a whole count, or metres to three decimals. */
  quantity: string;
  unit: 'ea' | 'm';
  verified: boolean;
  note: string | null;
};

export type SupplierOrder = {
  version: 2;
  heading: string;
  number: string;
  generatedAt: string;
  state: SupplierOrderState;
  orderedBy: {
    name: string;
    address: string | null;
    phone: string | null;
    email: string | null;
    abn: string | null;
  };
  deliverTo: {
    name: string;
    address: string | null;
    contact: string | null;
    phone: string | null;
    requiredBy: string | null;
  };
  job: { title: string; number: string; site: string };
  product: {
    manufacturer: string;
    profile: string;
    material: string;
    thickness: string | null;
    coating: string;
    colour: string | null;
    coverMm: number | null;
    maxLengthMm: number | null;
    catalogueRevision: string;
    verification: CatalogueProfile['verificationState'];
    sourceNote: string;
  };
  lines: SupplierOrderLine[];
  /** Manufacturing conditions that have failed or are unverified. */
  blockers: string[];
  /** Business facts nobody has supplied yet. Listed, never guessed. */
  placeholders: string[];
  provenance: {
    bomFingerprint: string;
    calcInputFingerprint: string | null;
    calcOutputFingerprint: string | null;
    engineVersion: string | null;
    totalSheets: number;
    totalSheetLengthMm: number;
    recordType: SourceType;
  };
  fingerprint: string;
};

export type SupplierOrderInput = {
  number: string;
  generatedAt: string;
  company: Company;
  customer: Customer | undefined;
  job: Job;
  profile: CatalogueProfile | null;
  bom: BomResult;
  layout: LayoutResult;
  calculation: { inputFingerprint: string; outputFingerprint: string; engineVersion: string } | null;
  orderBlockers: string[];
  colour: string | null;
  requiredBy: string | null;
};

const INVALID_QUANTITY = 'The bill of materials supplied an invalid quantity for this line.';

/** Whole millimetres from millionths of a metre, using integer arithmetic only. */
function millimetresFromMicro(quantityMicro: number): number {
  return Math.round(quantityMicro / 1_000);
}

function isUsableQuantity(quantityMicro: number): boolean {
  return Number.isFinite(quantityMicro) && quantityMicro >= 0;
}

/** Metres with three decimals, written from whole millimetres so nothing is rounded away. */
export function formatMetres(totalLengthMm: number): string {
  const sign = totalLengthMm < 0 ? '-' : '';
  const magnitude = Math.abs(Math.trunc(totalLengthMm));
  const whole = Math.floor(magnitude / 1_000);
  const fraction = String(magnitude % 1_000).padStart(3, '0');
  return `${sign}${whole}.${fraction}`;
}

/** The quantity as a document prints it: metres to the millimetre, or a whole count. */
export function formatQuantity(line: SupplierOrderLine): string {
  return `${line.quantity} ${line.unit}`;
}

type LineBuild = { line: SupplierOrderLine; problem: string | null };

function lineFromBom(line: BomResult['lines'][number]): LineBuild {
  const usable = isUsableQuantity(line.quantityMicro);
  const detail: string[] = [];
  const unit = line.unit === 'm' ? 'm' : 'ea';
  const totalLengthMm = unit === 'm' && usable ? millimetresFromMicro(line.quantityMicro) : null;
  if (line.category === 'sheet' && line.lengthMm) detail.push(`Cut to ${line.lengthMm} mm`);
  if (line.category === 'flashing') detail.push('Lineal metres of finished run');
  if (totalLengthMm !== null) detail.push(`Total ${totalLengthMm} mm`);

  const note = [line.note ?? null, usable ? null : INVALID_QUANTITY].filter(Boolean).join(' ') || null;

  return {
    line: {
      key: line.key,
      kind: line.category,
      item: line.description,
      detail,
      lengthMm: line.category === 'sheet' ? (line.lengthMm ?? null) : null,
      totalLengthMm,
      quantityMicro: usable ? line.quantityMicro : 0,
      quantity:
        unit === 'm'
          ? formatMetres(totalLengthMm ?? 0)
          : String(usable ? Math.round(line.quantityMicro / 1_000_000) : 0),
      unit,
      verified: !line.isPlaceholder,
      note,
    },
    problem: usable ? null : `${INVALID_QUANTITY} (${line.description})`,
  };
}

const HEADINGS: Record<SupplierOrderState, string> = {
  READY: 'MATERIAL ORDER',
  DETAILS_INCOMPLETE: 'MATERIAL ORDER — DETAILS INCOMPLETE',
  NOT_FOR_MANUFACTURE: 'MATERIAL ORDER — NOT FOR MANUFACTURE',
};

export function buildSupplierOrder(input: SupplierOrderInput): SupplierOrder {
  const { company, customer, job, profile, bom, layout, calculation } = input;

  const blockers: string[] = [];
  if (!layout.ok) blockers.push(layout.reason);
  if (bom.incomplete) blockers.push(...bom.warnings);
  const verification = profile?.verificationState ?? 'PLACEHOLDER';
  // Same wording as the order-grade condition, so an unverified specification is listed
  // once on the order however many checks noticed it.
  if (verification !== 'VERIFIED') blockers.push('Product specification is not verified.');
  blockers.push(...input.orderBlockers);

  const built = layout.ok ? bom.lines.map(lineFromBom) : [];
  for (const entry of built) if (entry.problem) blockers.push(entry.problem);
  const lines = built.map((entry) => entry.line);

  const uniqueBlockers = [...new Set(blockers.filter(Boolean))];

  const placeholders: string[] = [];
  if (!company.address) placeholders.push('Business address is not confirmed.');
  if (!input.colour) placeholders.push('Colour is not recorded on this job.');
  if (!input.requiredBy) placeholders.push('Required-by date is not recorded on this job.');

  // The manufacturing gate is answered first: an order that cannot be cut is not merely
  // incomplete, and saying so twice would blur which condition the operator has to fix.
  const state: SupplierOrderState =
    uniqueBlockers.length > 0 ? 'NOT_FOR_MANUFACTURE' : placeholders.length > 0 ? 'DETAILS_INCOMPLETE' : 'READY';

  const content = {
    version: 2 as const,
    state,
    orderedBy: {
      name: company.displayName,
      address: company.address,
      phone: company.phone,
      email: company.email,
      abn: company.abn,
    },
    deliverTo: {
      name: customer?.name ?? 'Customer not recorded',
      address: job.siteAddress || customer?.address || null,
      contact: customer?.contactName ?? null,
      phone: customer?.phone ?? null,
      requiredBy: input.requiredBy,
    },
    job: { title: job.title, number: job.jobNumber, site: job.siteAddress },
    product: {
      manufacturer: profile?.manufacturer ?? 'Product not selected',
      profile: profile?.name ?? 'Product not selected',
      material: profile?.material ?? 'Not specified',
      thickness: profile?.thicknessMm == null ? null : `${profile.thicknessMm} mm`,
      coating: profile?.coating ?? 'Not specified',
      colour: input.colour,
      coverMm: profile?.effectiveCoverMm ?? null,
      maxLengthMm: profile?.maxLengthMm ?? null,
      catalogueRevision: profile?.revision ?? '—',
      verification,
      sourceNote: profile?.sourceNote ?? 'No catalogue source recorded.',
    },
    // A failed layout means nothing was calculated, so there is nothing to order.
    lines,
    blockers: uniqueBlockers,
    placeholders,
    provenance: {
      bomFingerprint: fingerprint(bom.lines),
      calcInputFingerprint: calculation?.inputFingerprint ?? null,
      calcOutputFingerprint: calculation?.outputFingerprint ?? null,
      engineVersion: calculation?.engineVersion ?? null,
      totalSheets: layout.ok ? layout.totalSheets : 0,
      totalSheetLengthMm: layout.ok ? layout.totalSheetLengthMm : 0,
      recordType: job.sourceType,
    },
  };

  return {
    ...content,
    heading: HEADINGS[state],
    number: input.number,
    generatedAt: input.generatedAt,
    fingerprint: fingerprint(content),
  };
}

/**
 * The written forms of one order.
 *
 * A cutting schedule and a full material list carry the same order in different shapes. The
 * adapter is the seam: the order is built once, and an adapter only decides how it is
 * written out, so no format can disagree with the calculation.
 */
export type SupplierAdapter = {
  id: string;
  label: string;
  description: string;
  csv(order: SupplierOrder): string;
};

function cell(value: string | number | null): string {
  const text = value === null ? '' : String(value);
  return `"${text.replace(/"/g, '""')}"`;
}

function csvRows(rows: (string | number | null)[][]): string {
  return rows.map((row) => row.map(cell).join(',')).join('\n');
}

/** A document that is not ready says so in its own first row, in the same words everywhere. */
function statusLine(order: SupplierOrder): string[] {
  if (order.state === 'READY') return [];
  const reason =
    order.state === 'NOT_FOR_MANUFACTURE' ? 'NOT FOR MANUFACTURE' : 'DETAILS INCOMPLETE — DO NOT ORDER YET';
  return [`${order.heading} — ${reason}`];
}

function lengthCell(line: SupplierOrderLine): string {
  if (line.lengthMm !== null) return String(line.lengthMm);
  if (line.totalLengthMm !== null) return String(line.totalLengthMm);
  if (line.kind === 'sheet') return 'Cut length not recorded';
  return '';
}

const genericAdapter: SupplierAdapter = {
  id: 'generic',
  label: 'Generic material order',
  description: 'One row per item, with the specification, cut length, quantity and verification state.',
  csv: (order) =>
    csvRows([
      ...statusLine(order).map((line) => [line]),
      [
        'Item',
        'Category',
        'Description',
        'Material',
        'Thickness',
        'Colour',
        'Cut length (mm)',
        'Quantity',
        'Unit',
        'Verified',
        'Note',
      ],
      ...order.lines.map((line) => [
        line.item,
        line.kind,
        line.detail.join(' · ') || line.item,
        order.product.material,
        order.product.thickness,
        order.product.colour,
        line.lengthMm,
        line.quantity,
        line.unit,
        line.verified ? 'Yes' : 'No',
        line.note,
      ]),
    ]),
};

/**
 * A cutting schedule. Every row names the material it is for, because a column of lengths
 * with no item beside it is not an instruction: a flashing measured in lineal metres and a
 * count of fasteners belong in the same schedule only when each says what it is.
 */
const cutListAdapter: SupplierAdapter = {
  id: 'cut-list',
  label: 'Cut list and material schedule',
  description:
    'Sheets with their cut lengths, then the flashings and fixings, each named with its quantity and unit.',
  csv: (order) =>
    csvRows([
      ...statusLine(order).map((line) => [line]),
      ['Item', 'Category', 'Description', 'Length (mm)', 'Quantity', 'Unit', 'Verified'],
      ...order.lines.map((line) => [
        line.item,
        line.kind,
        line.detail.join(' · ') || line.item,
        lengthCell(line),
        line.quantity,
        line.unit,
        line.verified ? 'Yes' : 'No',
      ]),
    ]),
};

export const SUPPLIER_ADAPTERS: SupplierAdapter[] = [genericAdapter, cutListAdapter];

/** Order numbers are allocated at export, so the record and the document agree. */
export function nextSupplierOrderNumber(existing: { number: string }[]): string {
  const numbers = existing.map((entry) => Number(entry.number.replace(/\D/g, ''))).filter((n) => Number.isFinite(n));
  const max = numbers.length > 0 ? Math.max(...numbers) : 0;
  return `SO-${String(max + 1).padStart(4, '0')}`;
}

export function adapterById(id: string): SupplierAdapter {
  return SUPPLIER_ADAPTERS.find((adapter) => adapter.id === id) ?? genericAdapter;
}
