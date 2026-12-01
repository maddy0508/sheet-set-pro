import { describe, expect, it } from 'vitest';
import type { DocLine, Estimate, Quote } from '@/data/types';
import {
  commercialDraftsIn,
  diffProposals,
  proposalFromEstimate,
  proposalFromQuote,
  rederiveProposal,
  rebuildBlockers,
  totalsFor,
  type CommercialProposal,
  type CurrentPricing,
} from './commercialRecovery';

/**
 * Re-deriving a refused draft is arithmetic plus a decision. The arithmetic is here: what the
 * draft said, what the job says now, and the difference between them, line by line and in money.
 */

const SHEET: DocLine = {
  key: 'roof-sheet',
  description: 'Roof sheet, 0.48 BMT',
  qtyMicro: 40_000_000,
  unit: 'm',
  unitPriceCents: 1850,
  isPlaceholder: false,
};
const RIDGE: DocLine = {
  key: 'ridge',
  description: 'Ridge capping',
  qtyMicro: 8_000_000,
  unit: 'm',
  unitPriceCents: 2400,
  isPlaceholder: false,
};
const GUTTER: DocLine = {
  key: 'gutter',
  description: 'Box gutter',
  qtyMicro: 6_000_000,
  unit: 'm',
  unitPriceCents: 5200,
  isPlaceholder: false,
};

const estimate: Estimate = {
  id: 'est-1',
  jobId: 'job-1',
  revision: 3,
  lines: [SHEET, RIDGE],
  marginBp: 2000,
  labourCents: 120_000,
  totals: totalsFor([SHEET, RIDGE], 120_000, { gstApplied: false, gstRateBp: 0 }),
  fingerprint: 'fingerprint-1',
  createdAt: '2026-11-30T00:00:00.000Z',
  updatedAt: '2026-11-30T00:00:00.000Z',
};

const quote = (status: Quote['status']): Quote => ({
  id: 'quote-1',
  jobId: 'job-1',
  estimateId: 'est-1',
  number: 'Q-0004',
  revision: 1,
  status,
  lines: [SHEET, RIDGE],
  totals: totalsFor([SHEET, RIDGE], 0, { gstApplied: true, gstRateBp: 1000 }),
  gstApplied: true,
  gstRateBp: 1000,
  issuedAt: '2026-11-30T00:00:00.000Z',
  validUntil: null,
  fingerprint: 'quote-fingerprint',
  geometryFingerprint: 'geometry-1',
  snapshot: null,
  createdAt: '2026-11-30T00:00:00.000Z',
});

/** The job as it stands today: the sheet is longer, the ridge is the same, a gutter appeared. */
const pricing: CurrentPricing = {
  lines: [
    { ...SHEET, qtyMicro: 44_000_000 },
    RIDGE,
    GUTTER,
  ],
  labourCents: 132_000,
  areaMm2: 0,
  gstApplied: true,
  gstRateBp: 1000,
  blockers: [],
};

const proposal = (): CommercialProposal => proposalFromEstimate(estimate);

describe('what counts as a recoverable commercial draft', () => {
  it('treats an estimate as a draft and an issued quote as history', () => {
    expect(proposalFromEstimate(estimate).label).toBe('Estimate revision 3');
    expect(proposalFromQuote(quote('draft'))?.label).toBe('Draft quote Q-0004');
    expect(proposalFromQuote(quote('issued'))).toBeNull();
    expect(proposalFromQuote(quote('accepted'))).toBeNull();
  });

  it('reads only the drafts out of a refused payload', () => {
    const drafts = commercialDraftsIn({
      estimates: [{ id: 'e1', revision: 2, lines: [] }],
      quotes: [
        { id: 'q1', status: 'draft', number: 'Q-0002' },
        { id: 'q2', status: 'issued', number: 'Q-0003' },
      ],
      invoices: [{ id: 'i1', status: 'draft' }],
    });
    expect(drafts.map((draft) => draft.kind)).toEqual(['estimate', 'quote-draft']);
    expect(drafts.map((draft) => draft.row.id)).toEqual(['e1', 'q1']);
  });
});

describe('rebuilding a draft against current data', () => {
  it('takes quantities and rates from the job as it stands', () => {
    const after = rederiveProposal(proposal(), pricing, 'current-prices');
    expect(after.lines.map((line) => line.key)).toEqual(['roof-sheet', 'ridge', 'gutter']);
    expect(after.lines[0].qtyMicro).toBe(44_000_000);
    expect(after.labourCents).toBe(132_000);
    // The margin the draft was built with is kept; the rates come from the current catalogue.
    expect(after.marginBp).toBe(2000);
  });

  it('keeps the rates a draft already quoted when the operator asks it to', () => {
    const current: CurrentPricing = {
      ...pricing,
      lines: [
        { ...SHEET, qtyMicro: 44_000_000, unitPriceCents: 2100 },
        { ...RIDGE, qtyMicro: 9_000_000, unitPriceCents: 2600 },
        GUTTER,
      ],
    };
    const after = rederiveProposal(proposal(), current, 'preserve-rates');
    const sheet = after.lines.find((line) => line.key === 'roof-sheet')!;
    const ridge = after.lines.find((line) => line.key === 'ridge')!;
    expect(sheet.qtyMicro).toBe(44_000_000);
    expect(sheet.unitPriceCents).toBe(1850);
    expect(ridge.qtyMicro).toBe(9_000_000);
    expect(ridge.unitPriceCents).toBe(2400);
    // A line the draft never had is priced at today's rate.
    expect(after.lines.find((line) => line.key === 'gutter')!.unitPriceCents).toBe(5200);
  });

  it('drops a line the current specification no longer produces', () => {
    const current: CurrentPricing = { ...pricing, lines: [{ ...SHEET, qtyMicro: 44_000_000 }] };
    const after = rederiveProposal(proposal(), current, 'preserve-rates');
    expect(after.lines.map((line) => line.key)).toEqual(['roof-sheet']);
  });

  it('applies the current GST setting to the rebuilt totals', () => {
    const after = rederiveProposal(proposal(), pricing, 'current-prices');
    expect(after.gstApplied).toBe(true);
    expect(after.totals.gstCents).toBeGreaterThan(0);
    const subtotalOfLines = after.lines.reduce(
      (sum, line) => sum + Math.round((line.qtyMicro * line.unitPriceCents) / 1_000_000),
      0,
    );
    expect(after.totals.subtotalCents).toBe(subtotalOfLines + after.labourCents);
    expect(after.totals.totalCents).toBe(after.totals.subtotalCents + after.totals.gstCents);
  });
});

describe('showing the operator the difference', () => {
  it('names each changed line and totals the change in money', () => {
    const before = proposal();
    const after = rederiveProposal(before, pricing, 'current-prices');
    const diff = diffProposals(before, after);

    const statuses = Object.fromEntries(diff.lines.map((line) => [line.key, line.status]));
    expect(statuses).toEqual({ 'roof-sheet': 'quantity', ridge: 'unchanged', gutter: 'added' });
    expect(diff.lines.find((line) => line.key === 'roof-sheet')!.before!.amountCents).toBe(74_000);
    expect(diff.lines.find((line) => line.key === 'roof-sheet')!.after!.amountCents).toBe(81_400);
    expect(diff.lines.find((line) => line.key === 'gutter')!.before).toBeNull();
    expect(diff.labour).toEqual({ beforeCents: 120_000, afterCents: 132_000 });
    expect(diff.totals.totalDeltaCents).toBe(
      diff.totals.after.totalCents - diff.totals.before.totalCents,
    );
    expect(diff.changed).toBe(true);
  });

  it('reports a GST change rather than applying it silently', () => {
    const before = proposal();
    const after = rederiveProposal(before, pricing, 'current-prices');
    const diff = diffProposals(before, after);
    expect(diff.gst).toMatchObject({ beforeApplied: false, afterApplied: true, changed: true });
    expect(diff.totals.gstDeltaCents).toBe(diff.totals.after.gstCents);
  });

  it('does not claim a GST change when only the unrecorded rate differs', () => {
    const before = proposal();
    // The estimate recorded that nothing was charged, never the rate. The setting has one now.
    const same: CurrentPricing = {
      ...pricing,
      lines: before.lines.map((line) => ({ ...line })),
      labourCents: before.labourCents,
      gstApplied: false,
      gstRateBp: 1000,
    };
    const diff = diffProposals(before, rederiveProposal(before, same, 'current-prices'));
    expect(diff.gst.beforeRateKnown).toBe(false);
    expect(diff.gst.changed).toBe(false);
    expect(diff.changed).toBe(false);
  });

  it('compares the rate a draft quote actually recorded', () => {
    const before = proposalFromQuote(quote('draft'))!;
    const after = rederiveProposal(before, { ...pricing, gstRateBp: 1200 }, 'current-prices');
    expect(diffProposals(before, after).gst).toMatchObject({
      beforeRateBp: 1000,
      afterRateBp: 1200,
      beforeRateKnown: true,
      changed: true,
    });
  });

  it('says so when nothing changed, so a rebuild is not mistaken for a repricing', () => {
    const before = proposal();
    const same: CurrentPricing = {
      ...pricing,
      lines: before.lines.map((line) => ({ ...line })),
      labourCents: before.labourCents,
      gstApplied: false,
      gstRateBp: 0,
    };
    const diff = diffProposals(before, rederiveProposal(before, same, 'current-prices'));
    expect(diff.changed).toBe(false);
    expect(diff.lines.every((line) => line.status === 'unchanged')).toBe(true);
  });

  it('carries the reason a rebuild is impossible through to the operator', () => {
    const diff = diffProposals(proposal(), proposal(), rebuildBlockers('no-roof'));
    expect(diff.blockers[0]).toMatch(/no roof planes/i);
    expect(rebuildBlockers('current')).toEqual([]);
  });
});
