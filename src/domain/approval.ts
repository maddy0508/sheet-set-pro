import type { PlaneGeometry } from './types';
import { fingerprint } from './units';

/**
 * Operator approval is a statement about one roof geometry, not about a job forever.
 * The record carries a fingerprint of the geometry that was on screen when the
 * operator accepted it, so editing a plane afterwards makes the approval visibly
 * stale instead of silently releasing different geometry for manufacture.
 */
export type ApprovalRecord = {
  operatorApproved: boolean;
  operatorApprovedAt: string | null;
  operatorApprovedFingerprint: string | null;
};

export type ApprovalState =
  | { state: 'NOT_APPROVED'; reason: string }
  | { state: 'CURRENT'; reason: string; approvedAt: string; fingerprint: string }
  | { state: 'STALE'; reason: string; approvedAt: string | null; fingerprint: string | null };

/** Stable across plane order; changes when anything manufacturing-relevant changes. */
export function geometryApprovalFingerprint(planes: readonly PlaneGeometry[]): string {
  const canonical = planes
    .map((plane) => ({
      ref: plane.ref.trim(),
      xMm: plane.xMm,
      yMm: plane.yMm,
      widthMm: plane.widthMm,
      lengthMm: plane.lengthMm,
      pitchMicrodeg: plane.pitchMicrodeg,
      fall: plane.fall ?? 'south',
      ridgeWidthMm: plane.ridgeWidthMm ?? null,
    }))
    .sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
  return fingerprint({ schema: 'ssp.geometry-approval/1', planes: canonical });
}

/**
 * A quote or supplier order releases one roof revision commercially. It is only
 * permitted while the operator's approval still covers the geometry on screen.
 * Returns the operator-readable reason when release is blocked, otherwise null.
 */
export function releaseBlocker(record: ApprovalRecord, planes: readonly PlaneGeometry[]): string | null {
  const approval = evaluateApproval(record, planes);
  return approval.state === 'CURRENT' ? null : approval.reason;
}

export type GeometryRevisionState =
  | { state: 'CURRENT'; reason: string }
  | { state: 'STALE'; reason: string }
  | { state: 'UNRECORDED'; reason: string };

export type QuoteGeometryState = GeometryRevisionState;

/**
 * A quote was priced from one roof revision. Comparing its stamped fingerprint with
 * the geometry on screen tells the operator when the priced revision is no longer
 * the one that would be manufactured.
 */
export function quoteGeometryState(
  quote: { geometryFingerprint: string | null },
  planes: readonly PlaneGeometry[],
): GeometryRevisionState {
  if (!quote.geometryFingerprint) {
    return {
      state: 'UNRECORDED',
      reason: 'This quote was issued before roof revisions were stamped, so its geometry cannot be checked.',
    };
  }
  if (quote.geometryFingerprint !== geometryApprovalFingerprint(planes)) {
    return {
      state: 'STALE',
      reason:
        'The roof geometry has changed since this quote was priced. Issue a new quote from the current revision before accepting or invoicing it.',
    };
  }
  return { state: 'CURRENT', reason: 'This quote was priced from the current roof revision.' };
}

/** An invoice bills one roof revision, stamped from the quote it was drafted from. */
export function invoiceGeometryState(
  invoice: { geometryFingerprint: string | null },
  planes: readonly PlaneGeometry[],
): GeometryRevisionState {
  if (!invoice.geometryFingerprint) {
    return {
      state: 'UNRECORDED',
      reason: 'This invoice does not record the roof revision it bills. Draft a new invoice from a current quote.',
    };
  }
  if (invoice.geometryFingerprint !== geometryApprovalFingerprint(planes)) {
    return {
      state: 'STALE',
      reason:
        'The roof geometry has changed since this invoice was drafted. Draft a new invoice from a current quote before issuing it.',
    };
  }
  return { state: 'CURRENT', reason: 'This invoice bills the current roof revision.' };
}

/** Invoice issue is blocked unless the invoice still bills the roof on screen. */
export function invoiceReleaseBlocker(
  invoice: { geometryFingerprint: string | null },
  planes: readonly PlaneGeometry[],
): string | null {
  const geometry = invoiceGeometryState(invoice, planes);
  return geometry.state === 'CURRENT' ? null : geometry.reason;
}

/** Invoice drafting and issue are blocked unless the quote still describes this roof. */
export function quoteReleaseBlocker(
  quote: { geometryFingerprint: string | null },
  planes: readonly PlaneGeometry[],
): string | null {
  const geometry = quoteGeometryState(quote, planes);
  return geometry.state === 'CURRENT' ? null : geometry.reason;
}

/**
 * A stale draft is replaced, not edited. Superseding is only available for a draft that
 * no longer bills the roof on screen; a current draft should be issued instead.
 */
export function invoiceSupersedeBlocker(
  invoice: { status: string; number: string; geometryFingerprint: string | null },
  planes: readonly PlaneGeometry[],
): string | null {
  if (invoice.status !== 'draft') {
    return `${invoice.number} is not a draft invoice, so it cannot be superseded.`;
  }
  const blocker = invoiceReleaseBlocker(invoice, planes);
  if (!blocker) {
    return `${invoice.number} already bills the current roof revision. Issue it instead of superseding it.`;
  }
  return null;
}

/**
 * The quote that can back a fresh invoice: accepted first, then issued, and only while its
 * priced revision still matches the roof. A stale quote is never silently preferred.
 */
export function currentInvoiceQuote<T extends { status: string; geometryFingerprint: string | null }>(
  quotes: readonly T[],
  planes: readonly PlaneGeometry[],
): T | null {
  const current = quotes.filter(
    (quote) =>
      (quote.status === 'accepted' || quote.status === 'issued') && quoteGeometryState(quote, planes).state === 'CURRENT',
  );
  return current.find((quote) => quote.status === 'accepted') ?? current.find((quote) => quote.status === 'issued') ?? null;
}

/**
 * Quotes still open to the customer (issued or accepted) whose priced revision is no
 * longer the roof on screen. They need re-pricing before they can be invoiced, so the
 * job attention list surfaces them when the operator approves a new revision.
 */
export function staleOpenQuotes<T extends { status: string; geometryFingerprint: string | null }>(
  quotes: readonly T[],
  planes: readonly PlaneGeometry[],
): T[] {
  return quotes.filter(
    (quote) =>
      (quote.status === 'issued' || quote.status === 'accepted') &&
      quoteGeometryState(quote, planes).state !== 'CURRENT',
  );
}

export function evaluateApproval(record: ApprovalRecord, planes: readonly PlaneGeometry[]): ApprovalState {
  const current = geometryApprovalFingerprint(planes);

  if (!record.operatorApproved) {
    return { state: 'NOT_APPROVED', reason: 'Operator approval has not been recorded for this roof.' };
  }
  if (!record.operatorApprovedFingerprint) {
    return {
      state: 'STALE',
      reason:
        'This approval was recorded before approvals were tied to the roof geometry, so it cannot cover this revision. Review the roof and approve it again.',
      approvedAt: record.operatorApprovedAt,
      fingerprint: null,
    };
  }
  if (record.operatorApprovedFingerprint !== current) {
    return {
      state: 'STALE',
      reason:
        'The roof geometry changed after the operator approved it. Review the change and approve this revision before any manufacturing release.',
      approvedAt: record.operatorApprovedAt,
      fingerprint: record.operatorApprovedFingerprint,
    };
  }
  return {
    state: 'CURRENT',
    reason: 'The operator has approved this roof geometry.',
    approvedAt: record.operatorApprovedAt ?? '',
    fingerprint: current,
  };
}
