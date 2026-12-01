import type { DocLine, DocumentTotals, Estimate, Quote } from '@/data/types';
import { computeTotals, repriceLineStructure } from './pricing';
import { fingerprint } from './units';

/**
 * Recovering a draft estimate or a draft quote that a refused save left on the device.
 *
 * An estimate is a draft: nothing has been sent, so it can be rebuilt from the job as it stands
 * today — the current roof, the current catalogue prices, the current GST setting. A draft quote
 * is the same kind of thing. An issued quote, an invoice or a payment is not: those are
 * historical documents and are never rebuilt here.
 *
 * Rebuilding is not applying. The caller shows the difference, and only an explicit acceptance
 * writes the new draft, which is a new revision. The refused proposal stays on the device until
 * that decision is made.
 */

export type CommercialKind = 'estimate' | 'quote-draft';

export type CommercialProposal = {
  kind: CommercialKind;
  id: string;
  jobId: string;
  label: string;
  revision: number;
  /** The quote number, when the proposal is a quote. */
  number: string | null;
  lines: DocLine[];
  marginBp: number;
  /** Installation labour, in cents, already included in `totals` but not in `lines`. */
  labourCents: number;
  gstApplied: boolean;
  gstRateBp: number;
  /** Estimates record whether GST was charged, not the rate it was charged at. */
  gstRateKnown: boolean;
  totals: DocumentTotals;
};

export const LABOUR_LINE_KEY = 'labour';

const estimateLabel = (revision: number) => `Estimate revision ${revision}`;

export function proposalFromEstimate(estimate: Estimate): CommercialProposal {
  return {
    kind: 'estimate',
    id: estimate.id,
    jobId: estimate.jobId,
    label: estimateLabel(estimate.revision),
    revision: estimate.revision,
    number: null,
    lines: estimate.lines,
    marginBp: estimate.marginBp,
    labourCents: estimate.labourCents,
    gstApplied: estimate.totals.gstCents > 0,
    gstRateBp: 0,
    gstRateKnown: false,
    totals: estimate.totals,
  };
}

/** A quote is only a draft while it is a draft. Anything issued is history. */
export function proposalFromQuote(quote: Quote): CommercialProposal | null {
  if (quote.status !== 'draft') return null;
  return {
    kind: 'quote-draft',
    id: quote.id,
    jobId: quote.jobId,
    label: `Draft quote ${quote.number}`,
    revision: quote.revision,
    number: quote.number,
    lines: quote.lines,
    marginBp: 0,
    labourCents: 0,
    gstApplied: quote.gstApplied,
    gstRateBp: quote.gstRateBp,
    gstRateKnown: true,
    totals: quote.totals,
  };
}

/**
 * The draft rows a refused payload carried, newest first. An estimate is always a draft; a quote
 * only counts while its stored status is still `draft`.
 */
export function commercialDraftsIn(rows: {
  estimates?: Record<string, unknown>[];
  quotes?: Record<string, unknown>[];
}): { kind: CommercialKind; row: Record<string, unknown> }[] {
  const found: { kind: CommercialKind; row: Record<string, unknown> }[] = [];
  for (const row of rows.estimates ?? []) found.push({ kind: 'estimate', row });
  for (const row of rows.quotes ?? []) {
    if (row.status === 'draft') found.push({ kind: 'quote-draft', row });
  }
  return found;
}

/** What the current job would be priced at, and what stops it being priced at all. */
export type CurrentPricing = {
  lines: DocLine[];
  labourCents: number;
  areaMm2: number;
  gstApplied: boolean;
  gstRateBp: number;
  blockers: string[];
};

/**
 * Line totals plus labour, taxed the way every estimate in this application is taxed: GST is
 * computed on the priced lines and labour is added on top. One function, so a rebuilt draft and
 * a freshly saved one cannot disagree.
 */
export function totalsFor(lines: DocLine[], labourCents: number, gst: { gstApplied: boolean; gstRateBp: number }): DocumentTotals {
  const totals = computeTotals(
    lines.map((line) => ({ qtyMicro: line.qtyMicro, unitPriceCents: line.unitPriceCents })),
    { gstRateBp: gst.gstRateBp, gstApplied: gst.gstApplied },
  );
  return {
    subtotalCents: totals.subtotalCents + labourCents,
    gstCents: totals.gstCents,
    totalCents: totals.totalCents + labourCents,
  };
}

export type RederiveStrategy = 'current-prices' | 'preserve-rates';

export const STRATEGY_LABEL: Record<RederiveStrategy, string> = {
  'current-prices': 'Reprice at current catalogue prices',
  'preserve-rates': 'Keep the quoted rates, update quantities',
};

export const STRATEGY_HELP: Record<RederiveStrategy, string> = {
  'current-prices':
    'Quantities and rates both come from the job as it stands today, with the same margin the draft used.',
  'preserve-rates':
    'Quantities follow the current roof and specification, but a rate the draft already quoted is carried over where the unit still matches.',
};

/**
 * Rebuild a draft against current data. The proposal keeps its own margin, its own line order and
 * its own rates when the operator chooses to preserve them; everything else is recalculated.
 */
export function rederiveProposal(
  proposal: CommercialProposal,
  pricing: CurrentPricing,
  strategy: RederiveStrategy,
): CommercialProposal {
  const current = pricing.lines.filter((line) => line.key !== LABOUR_LINE_KEY);
  const quoted = proposal.lines.filter((line) => line.key !== LABOUR_LINE_KEY);
  const lines =
    strategy === 'preserve-rates' ? repriceLineStructure(quoted, current) : current.map((line) => ({ ...line }));
  const labourCents = pricing.labourCents;
  const gst = { gstApplied: pricing.gstApplied, gstRateBp: pricing.gstRateBp };
  return {
    ...proposal,
    lines,
    labourCents,
    gstApplied: pricing.gstApplied,
    gstRateBp: pricing.gstRateBp,
    totals: totalsFor(lines, labourCents, gst),
  };
}

export type LineDiffStatus = 'unchanged' | 'quantity' | 'price' | 'quantity-and-price' | 'added' | 'removed';

export type CommercialLineDiff = {
  key: string;
  description: string;
  unit: string;
  before: { qtyMicro: number; unitPriceCents: number; amountCents: number } | null;
  after: { qtyMicro: number; unitPriceCents: number; amountCents: number } | null;
  status: LineDiffStatus;
};

export type CommercialDiff = {
  before: CommercialProposal;
  after: CommercialProposal;
  lines: CommercialLineDiff[];
  labour: { beforeCents: number; afterCents: number };
  totals: {
    before: DocumentTotals;
    after: DocumentTotals;
    subtotalDeltaCents: number;
    gstDeltaCents: number;
    totalDeltaCents: number;
  };
  gst: {
    beforeApplied: boolean;
    afterApplied: boolean;
    beforeRateBp: number;
    afterRateBp: number;
    beforeRateKnown: boolean;
    changed: boolean;
  };
  changed: boolean;
  blockers: string[];
};

const amountOf = (line: DocLine) => Math.round((line.qtyMicro * line.unitPriceCents) / 1_000_000);

const snapshotOf = (line: DocLine) => ({
  qtyMicro: line.qtyMicro,
  unitPriceCents: line.unitPriceCents,
  amountCents: amountOf(line),
});

/** What the operator is about to accept, line by line and in totals. */
export function diffProposals(
  before: CommercialProposal,
  after: CommercialProposal,
  blockers: string[] = [],
): CommercialDiff {
  const afterByKey = new Map(after.lines.map((line) => [line.key, line]));
  const seen = new Set<string>();
  const lines: CommercialLineDiff[] = [];

  for (const line of before.lines) {
    const next = afterByKey.get(line.key);
    seen.add(line.key);
    if (!next) {
      lines.push({ key: line.key, description: line.description, unit: line.unit, before: snapshotOf(line), after: null, status: 'removed' });
      continue;
    }
    const qtyChanged = line.qtyMicro !== next.qtyMicro;
    const priceChanged = line.unitPriceCents !== next.unitPriceCents;
    const status: LineDiffStatus = qtyChanged && priceChanged ? 'quantity-and-price' : qtyChanged ? 'quantity' : priceChanged ? 'price' : 'unchanged';
    lines.push({
      key: line.key,
      description: next.description,
      unit: next.unit,
      before: snapshotOf(line),
      after: snapshotOf(next),
      status,
    });
  }

  for (const line of after.lines) {
    if (seen.has(line.key)) continue;
    lines.push({ key: line.key, description: line.description, unit: line.unit, before: null, after: snapshotOf(line), status: 'added' });
  }

  const changed =
    lines.some((line) => line.status !== 'unchanged') ||
    before.labourCents !== after.labourCents ||
    before.totals.totalCents !== after.totals.totalCents ||
    before.gstApplied !== after.gstApplied ||
    (before.gstRateKnown && before.gstRateBp !== after.gstRateBp);

  return {
    before,
    after,
    lines,
    labour: { beforeCents: before.labourCents, afterCents: after.labourCents },
    totals: {
      before: before.totals,
      after: after.totals,
      subtotalDeltaCents: after.totals.subtotalCents - before.totals.subtotalCents,
      gstDeltaCents: after.totals.gstCents - before.totals.gstCents,
      totalDeltaCents: after.totals.totalCents - before.totals.totalCents,
    },
    gst: {
      beforeApplied: before.gstApplied,
      afterApplied: after.gstApplied,
      beforeRateBp: before.gstRateBp,
      afterRateBp: after.gstRateBp,
      beforeRateKnown: before.gstRateKnown,
      changed:
        before.gstApplied !== after.gstApplied ||
        (before.gstRateKnown && before.gstRateBp !== after.gstRateBp),
    },
    changed,
    blockers,
  };
}

/** The line set a rebuilt draft would be stored with, so it can be fingerprinted before saving. */
export function proposalFingerprint(proposal: CommercialProposal): string {
  return fingerprint({
    lines: proposal.lines,
    marginBp: proposal.marginBp,
    labourCents: proposal.labourCents,
  });
}

export type CommercialSourceState = 'current' | 'missing-job' | 'no-roof' | 'no-product';

/**
 * Why a draft cannot be rebuilt at all. Anything listed here stops the rebuild rather than
 * producing a draft priced from nothing.
 */
export function rebuildBlockers(source: CommercialSourceState): string[] {
  switch (source) {
    case 'missing-job':
      return ['That job is no longer part of this workspace, so the draft cannot be rebuilt here.'];
    case 'no-roof':
      return ['The job has no roof planes, so there is nothing to price. Rebuild the roof first.'];
    case 'no-product':
      return ['The job has no product selected, so there is no current specification to price against.'];
    default:
      return [];
  }
}
