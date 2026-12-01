// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { AppStoreProvider, useStore } from '@/data/store';
import { quoteGeometryState } from '@/domain/approval';
import { invoicePaymentState, jobOutstanding } from '@/domain/commercial';
import { formatCents } from '@/domain/units';
import { divideOutline, type PlaneDraft } from '@/domain/roofPlanes';
import type { OutlinePoint } from '@/domain/outline';
import { degToMicro } from '@/domain/units';
import type { DocLine, GeometryProvenance } from '@/data/types';

/**
 * One commercial walkthrough, driven through the real store rather than described.
 *
 * A synthetic roof is measured, approved, priced, quoted, invoiced and paid, and then the roof
 * changes. What is asserted is the set of relationships a quoting application lives or dies by: a
 * released document is bound to the geometry it was priced from, later work cannot rewrite that
 * binding, and a roof that no longer matches blocks the next release instead of quietly producing
 * a wrong number.
 */

const wrapper = ({ children }: { children: ReactNode }) => <AppStoreProvider>{children}</AppStoreProvider>;

const PITCH = degToMicro(22.5);

const RECT: OutlinePoint[] = [
  { xMm: 0, yMm: 0 },
  { xMm: 8000, yMm: 0 },
  { xMm: 8000, yMm: 4000 },
  { xMm: 0, yMm: 4000 },
];

/** The same roof, longer: a real change that must invalidate anything priced from the first one. */
const RECT_LONGER: OutlinePoint[] = [
  { xMm: 0, yMm: 0 },
  { xMm: 12000, yMm: 0 },
  { xMm: 12000, yMm: 4000 },
  { xMm: 0, yMm: 4000 },
];

/** Two 8 m planes meeting at a ridge on a 4 m run: the ordinary gable. */
const PLANES = [
  { ref: 'P1', xMm: 0, yMm: 0, widthMm: 8000, lengthMm: 2164, pitchMicrodeg: PITCH, fall: 'north' as const },
  { ref: 'P2', xMm: 0, yMm: 2000, widthMm: 8000, lengthMm: 2164, pitchMicrodeg: PITCH, fall: 'south' as const },
];

const PROVENANCE: GeometryProvenance = {
  kind: 'manual',
  imageRef: null,
  imageWidthPx: null,
  imageHeightPx: null,
  groundSampleMmPerPx: null,
  crsEpsg: null,
  georeferencing: 'none',
  controlPointResidualRm: null,
  aiModels: [],
  capturedAt: '2026-11-28T00:00:00.000Z',
  method: 'Synthetic test roof, entered by hand.',
};

function planesFor(outline: OutlinePoint[]): PlaneDraft[] {
  return divideOutline(outline, 'gable', { pitchMicrodeg: PITCH, fall: 'south' });
}

const LINES: DocLine[] = [
  { key: 'roof-sheet', description: 'Roof sheet, 0.48 BMT', qtyMicro: 40_000_000, unit: 'm', unitPriceCents: 1850, isPlaceholder: false },
  { key: 'ridge', description: 'Ridge capping', qtyMicro: 8_000_000, unit: 'm', unitPriceCents: 2400, isPlaceholder: false },
];

describe('the commercial path from a bare roof to a paid invoice', () => {
  it('keeps every released document tied to the roof revision it was priced from', () => {
    const { result } = renderHook(() => useStore(), { wrapper });
    const actions = () => result.current.actions;
    /** Every store write is a React state update, so each one is flushed inside act. */
    const run = <T,>(work: () => T): T => {
      let outcome!: T;
      act(() => {
        outcome = work();
      });
      return outcome;
    };

    run(() => actions().updateCompany({ abn: '00000000000', gstRegistered: true, gstRateBp: 1000, gstRateConfirmed: true }));

    // An approval names the accepted revision and the calculation recorded against it, so the
    // walkthrough accepts a revision and records the numbers before approving anything.
    let acceptRevisionFor = (_outline: OutlinePoint[]) => undefined as void;
    let recordCalc = (_output: string) => undefined as void;

    let jobId = '';
    run(() => {
      const customer = actions().saveCustomer({ name: 'Synthetic Customer Pty Ltd', email: 'customer@example.test' });
      const job = actions().saveJob({
        customerId: customer.id,
        title: 'Synthetic re-roof',
        siteAddress: '1 Synthetic Street, Bendigo VIC 3550',
      });
      jobId = job.id;
      for (const plane of PLANES) actions().addPlane(job.id, plane);
      const evidence = actions().addEvidence(job.id, {
        sourceKind: 'tape',
        note: 'Synthetic site measurement, 8.0 m ridge run checked twice.',
        accuracyClaimMm: 10,
        accuracyBasis: 'verified_by_test',
        isVerified: true,
      });
      actions().addMeasurement(job.id, {
        evidenceId: evidence.id,
        kind: 'ridge',
        label: 'Ridge run',
        valueMm: 8000,
        toleranceMm: 10,
        grade: 'order',
      });
    });

    acceptRevisionFor = (outline) =>
      run(() => {
        const saved = actions().saveGeometryRevision(jobId, {
          outline,
          planes: planesFor(outline),
          provenance: PROVENANCE,
          aiProposal: null,
          operatorEdits: 0,
        });
        expect(saved.ok).toBe(true);
        expect(actions().acceptGeometryRevision(saved.revision!.id).ok).toBe(true);
      });

    recordCalc = (output) =>
      run(() => {
        actions().recordSnapshot({
          jobId,
          inputFingerprint: output,
          outputFingerprint: output,
          engineVersion: 'synthetic-flow/1',
          totalSheets: 40,
          totalSheetLengthMm: 86_560,
          areaMm2: 34_624_000,
          blockingIssues: 0,
          executedIn: 'client',
          isAuthoritative: false,
        });
      });

    const job = () => result.current.state.jobs.find((item) => item.id === jobId)!;
    expect(result.current.state.planes.filter((plane) => plane.jobId === jobId)).toHaveLength(PLANES.length);
    expect(result.current.state.measurements.filter((item) => item.jobId === jobId)).toHaveLength(1);

    // Nothing is released before the operator approves the roof on screen.
    const estimateId = run(() => actions().saveEstimate(jobId, LINES, 2000, 120_000).id);
    expect(run(() => actions().issueQuote(jobId, estimateId, null)).ok).toBe(false);
    // No accepted revision yet: the approval cannot name what it covers.
    expect(run(() => actions().approveGeometry(jobId)).ok).toBe(false);
    acceptRevisionFor(RECT);
    // A revision with no calculation recorded has no numbers to approve.
    expect(run(() => actions().approveGeometry(jobId)).ok).toBe(false);
    recordCalc('0123456789abcdef');
    run(() => actions().approveGeometry(jobId));
    expect(job().operatorApproved).toBe(true);
    expect(run(() => actions().issueQuote(jobId, estimateId, null))).toEqual({ ok: true });

    const quote = result.current.state.quotes.find((item) => item.jobId === jobId)!;
    expect(quote.status).toBe('issued');
    expect(quote.geometryFingerprint).not.toBeNull();
    expect(quote.snapshot).not.toBeNull();
    expect(quote.snapshot?.fingerprint).toBe(quote.fingerprint);
    expect(quote.totals.gstCents).toBeGreaterThan(0);

    // A second tap on Issue quote must not put the same priced revision on the street twice.
    const duplicate = run(() => actions().issueQuote(jobId, estimateId, null));
    expect(duplicate.ok).toBe(false);
    expect(duplicate.message).toMatch(/already issued as quote Q-/);
    expect(result.current.state.quotes.filter((item) => item.jobId === jobId)).toHaveLength(1);

    // Invoice the quote, then take the money once.
    expect(run(() => actions().createInvoice(jobId, quote.id))).toEqual({ ok: true });
    // The same quote must not be billed twice by a second tap.
    const secondInvoice = run(() => actions().createInvoice(jobId, quote.id));
    expect(secondInvoice.ok).toBe(false);
    expect(secondInvoice.message).toMatch(/already on invoice INV-/);
    expect(result.current.state.invoices.filter((item) => item.jobId === jobId)).toHaveLength(1);
    const draftInvoice = result.current.state.invoices.find((item) => item.jobId === jobId)!;
    expect(draftInvoice.geometryFingerprint).toBe(quote.geometryFingerprint);
    expect(run(() => actions().issueInvoice(draftInvoice.id))).toEqual({ ok: true });

    const issued = result.current.state.invoices.find((item) => item.id === draftInvoice.id)!;
    expect(issued.status).toBe('issued');
    expect(issued.snapshot).not.toBeNull();

    const invoiceState = () => invoicePaymentState(
      result.current.state.invoices.find((item) => item.id === issued.id)!,
      result.current.state.allocations,
    );
    const outstanding = () => jobOutstanding(result.current.state.invoices, result.current.state.allocations);

    // A partial payment settles part of the invoice and is reported as such.
    const partial = {
      amountCents: 40_000,
      method: 'eft' as const,
      reference: 'SYNTH-1',
      receivedAt: '2026-11-28T00:00:00.000Z',
    };
    expect(invoiceState()).toBe('unpaid');
    expect(run(() => actions().addPayment(jobId, partial, 'synthetic-payment-1'))).toEqual({ ok: true });
    // The same key again is the same payment: a retry must not double the ledger.
    expect(run(() => actions().addPayment(jobId, partial, 'synthetic-payment-1')).ok).toBe(false);
    expect(result.current.state.payments.filter((item) => item.jobId === jobId)).toHaveLength(1);

    const recorded = result.current.state.payments.find((item) => item.jobId === jobId)!;
    expect(run(() => actions().allocatePayment(recorded.id, issued.id, partial.amountCents))).toEqual({ ok: true });
    expect(invoiceState()).toBe('part_paid');
    expect(outstanding()).toBe(issued.totals.totalCents - partial.amountCents);

    // More than the job owes is refused, and the refusal names the balance.
    const over = run(() =>
      actions().addPayment(jobId, { ...partial, amountCents: outstanding() + 100, reference: 'SYNTH-OVER' }, 'synthetic-payment-over'),
    );
    expect(over.ok).toBe(false);
    expect(over.message).toContain(formatCents(outstanding()));

    // The balance clears the invoice and the job reads as paid.
    const balance = outstanding();
    expect(run(() => actions().addPayment(jobId, { ...partial, amountCents: balance, reference: 'SYNTH-2' }, 'synthetic-payment-2'))).toEqual({ ok: true });
    const second = result.current.state.payments.find((item) => item.reference === 'SYNTH-2')!;
    expect(run(() => actions().allocatePayment(second.id, issued.id, balance))).toEqual({ ok: true });
    expect(invoiceState()).toBe('paid');
    expect(outstanding()).toBe(0);
    expect(result.current.state.payments.filter((item) => item.jobId === jobId)).toHaveLength(2);

    // A paid invoice takes no more money.
    const afterPaid = run(() => actions().addPayment(jobId, { ...partial, amountCents: 100, reference: 'SYNTH-3' }, 'synthetic-payment-3'));
    expect(afterPaid.ok).toBe(false);
    expect(afterPaid.message).toMatch(/already paid in full/);

    // The roof changes: a longer roof is traced and accepted.
    run(() => {
      const revision = actions().saveGeometryRevision(jobId, {
        outline: RECT_LONGER,
        planes: planesFor(RECT_LONGER),
        provenance: PROVENANCE,
        aiProposal: null,
        operatorEdits: 0,
      });
      expect(revision.ok).toBe(true);
      expect(actions().acceptGeometryRevision(revision.revision!.id).ok).toBe(true);
    });

    const planesNow = result.current.state.planes.filter((plane) => plane.jobId === jobId);

    // What was issued stays issued, on its own geometry, with its own snapshot.
    const quoteAfter = result.current.state.quotes.find((item) => item.id === quote.id)!;
    expect(quoteAfter.geometryFingerprint).toBe(quote.geometryFingerprint);
    expect(quoteAfter.fingerprint).toBe(quote.fingerprint);
    expect(quoteAfter.totals).toEqual(quote.totals);
    expect(quoteGeometryState(quoteAfter, planesNow).state).toBe('STALE');

    const invoiceAfter = result.current.state.invoices.find((item) => item.id === issued.id)!;
    expect(invoiceAfter.geometryFingerprint).toBe(issued.geometryFingerprint);
    expect(invoiceAfter.fingerprint).toBe(issued.fingerprint);
    expect(invoiceAfter.status).toBe('issued');

    // The new roof cannot be released until it is approved again.
    const secondId = run(() => actions().saveEstimate(jobId, LINES, 2000, 120_000).id);
    expect(run(() => actions().issueQuote(jobId, secondId, null)).ok).toBe(false);
    recordCalc('fedcba9876543210');
    run(() => actions().approveGeometry(jobId));
    expect(run(() => actions().issueQuote(jobId, secondId, null))).toEqual({ ok: true });

    const replacement = result.current.state.quotes.find((item) => item.id !== quote.id)!;
    expect(replacement.geometryFingerprint).not.toBe(quote.geometryFingerprint);

    // The stale quote cannot be invoiced against the new roof at all, so a wrong number cannot
    // leave the building by way of a document.
    const stale = run(() => actions().createInvoice(jobId, quote.id));
    expect(stale.ok).toBe(false);
    expect(stale.message).toMatch(/roof geometry has changed/i);

    // The quote priced from the current revision can be invoiced.
    expect(run(() => actions().createInvoice(jobId, replacement.id))).toEqual({ ok: true });
    const freshDraft = result.current.state.invoices.find((item) => item.status === 'draft' && item.quoteId === replacement.id)!;
    expect(freshDraft.geometryFingerprint).toBe(replacement.geometryFingerprint);
    expect(run(() => actions().issueInvoice(freshDraft.id))).toEqual({ ok: true });
  });
});
