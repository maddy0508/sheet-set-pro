import { describe, expect, it } from 'vitest';
import {
  approvalBindingBlocker,
  currentInvoiceQuote,
  evaluateApproval,
  geometryApprovalFingerprint,
  invoiceGeometryState,
  invoiceReleaseBlocker,
  invoiceSupersedeBlocker,
  quoteGeometryState,
  quoteReleaseBlocker,
  releaseBlocker,
  staleOpenQuotes,
  type ApprovalBinding,
  type ApprovalRecord,
} from './approval';
import { EMPTY_CATALOGUE, orderGradeBlockers } from './validation';
import type { PlaneGeometry } from './types';
import type { Job } from '@/data/types';
import { computeJob } from '@/lib/jobCalc';

const plane = (over: Partial<PlaneGeometry> = {}): PlaneGeometry => ({
  ref: 'A',
  xMm: 0,
  yMm: 0,
  widthMm: 6000,
  lengthMm: 4800,
  pitchMicrodeg: 22_500_000,
  fall: 'south',
  ridgeWidthMm: null,
  ...over,
});

const job = (over: Partial<Job> = {}): Job => ({
  id: 'job-1',
  customerId: 'customer-1',
  jobNumber: 'J-0001',
  title: 'Approval test roof',
  siteAddress: '',
  status: 'measured',
  notes: '',
  sourceType: 'TEST',
  profileId: null,
  crsEpsg: null,
  operatorApproved: false,
  operatorApprovedAt: null,
  operatorApprovedFingerprint: null,
  operatorApprovedRevisionId: null,
  operatorApprovedSnapshotId: null,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  ...over,
});

describe('geometry approval fingerprint', () => {
  it('does not depend on the order planes are listed in', () => {
    const a = plane({ ref: 'A' });
    const b = plane({ ref: 'B', xMm: 6000, widthMm: 4500 });
    expect(geometryApprovalFingerprint([a, b])).toBe(geometryApprovalFingerprint([b, a]));
  });

  it('changes when a manufacturing dimension changes', () => {
    const base = geometryApprovalFingerprint([plane()]);
    expect(geometryApprovalFingerprint([plane({ widthMm: 6001 })])).not.toBe(base);
    expect(geometryApprovalFingerprint([plane({ pitchMicrodeg: 22_500_001 })])).not.toBe(base);
    expect(geometryApprovalFingerprint([plane({ ridgeWidthMm: 3000 })])).not.toBe(base);
  });

  it('is the 16-character lowercase hex the database approval constraint accepts', () => {
    expect(geometryApprovalFingerprint([plane()])).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('operator approval state', () => {
  it('is not approved until an operator records it', () => {
    expect(evaluateApproval(job(), [plane()]).state).toBe('NOT_APPROVED');
  });

  it('is current only for the geometry the operator approved', () => {
    const planes = [plane()];
    const record = job({
      operatorApproved: true,
      operatorApprovedAt: '2026-11-02T03:04:05.000Z',
      operatorApprovedFingerprint: geometryApprovalFingerprint(planes),
    });
    expect(evaluateApproval(record, planes)).toMatchObject({
      state: 'CURRENT',
      approvedAt: '2026-11-02T03:04:05.000Z',
    });
  });

  it('goes stale when a plane is edited after approval', () => {
    const approved = [plane()];
    const record = job({
      operatorApproved: true,
      operatorApprovedAt: '2026-11-02T03:04:05.000Z',
      operatorApprovedFingerprint: geometryApprovalFingerprint(approved),
    });
    const edited = [plane({ lengthMm: 4900 })];
    const result = evaluateApproval(record, edited);
    expect(result.state).toBe('STALE');
    if (result.state === 'STALE') expect(result.reason).toMatch(/changed after the operator approved/);
  });

  it('treats an approval without a fingerprint as stale rather than trusting it', () => {
    const record = job({ operatorApproved: true, operatorApprovedAt: '2026-11-02T03:04:05.000Z' });
    const result = evaluateApproval(record, [plane()]);
    expect(result.state).toBe('STALE');
    if (result.state === 'STALE') expect(result.reason).toMatch(/before approvals were tied/);
  });
});

describe('commercial release gate', () => {
  const approved = (planes: PlaneGeometry[]) =>
    job({
      operatorApproved: true,
      operatorApprovedAt: '2026-11-02T03:04:05.000Z',
      operatorApprovedFingerprint: geometryApprovalFingerprint(planes),
    });

  it('refuses to release a quote before the operator approves the geometry', () => {
    expect(releaseBlocker(job(), [plane()])).toMatch(/approval has not been recorded/);
  });

  it('refuses to release a quote for geometry edited after approval', () => {
    const planes = [plane()];
    expect(releaseBlocker(approved(planes), [plane({ lengthMm: 4900 })])).toMatch(/changed after the operator approved/);
  });

  it('releases the quote for the exact geometry the operator approved', () => {
    const planes = [plane()];
    expect(releaseBlocker(approved(planes), planes)).toBeNull();
  });
});

describe('quote geometry stamp', () => {
  it('is current while the roof still matches the revision the quote was priced from', () => {
    const planes = [plane()];
    const quote = { geometryFingerprint: geometryApprovalFingerprint(planes) };
    expect(quoteGeometryState(quote, planes).state).toBe('CURRENT');
  });

  it('goes stale when a plane is edited after the quote was priced', () => {
    const pricedFrom = [plane()];
    const quote = { geometryFingerprint: geometryApprovalFingerprint(pricedFrom) };
    const result = quoteGeometryState(quote, [plane({ widthMm: 6100 })]);
    expect(result.state).toBe('STALE');
    if (result.state === 'STALE') expect(result.reason).toMatch(/roof geometry has changed/);
  });

  it('reports a quote without a stamp as unrecorded rather than assuming it matches', () => {
    expect(quoteGeometryState({ geometryFingerprint: null }, [plane()]).state).toBe('UNRECORDED');
  });

  it('lets an invoice be drafted from a quote that still matches the roof', () => {
    const planes = [plane()];
    expect(quoteReleaseBlocker({ geometryFingerprint: geometryApprovalFingerprint(planes) }, planes)).toBeNull();
  });

  it('blocks an invoice from a quote priced from different geometry', () => {
    const quote = { geometryFingerprint: geometryApprovalFingerprint([plane()]) };
    expect(quoteReleaseBlocker(quote, [plane({ widthMm: 6100 })])).toMatch(/roof geometry has changed/);
  });

  it('blocks an invoice from a quote with no recorded geometry', () => {
    expect(quoteReleaseBlocker({ geometryFingerprint: null }, [plane()])).toMatch(/before roof revisions were stamped/);
  });
});

describe('quote acceptance gate', () => {
  it('accepts a quote that still describes the roof', () => {
    const planes = [plane()];
    expect(quoteReleaseBlocker({ geometryFingerprint: geometryApprovalFingerprint(planes) }, planes)).toBeNull();
  });

  it('refuses to accept a quote priced from an older roof revision', () => {
    const quote = { geometryFingerprint: geometryApprovalFingerprint([plane()]) };
    expect(quoteReleaseBlocker(quote, [plane({ lengthMm: 4900 })])).toMatch(/before accepting or invoicing/);
  });
});

describe('invoice geometry stamp', () => {
  it('is current while the invoice still bills the roof on screen', () => {
    const planes = [plane()];
    expect(invoiceGeometryState({ geometryFingerprint: geometryApprovalFingerprint(planes) }, planes).state).toBe('CURRENT');
    expect(invoiceReleaseBlocker({ geometryFingerprint: geometryApprovalFingerprint(planes) }, planes)).toBeNull();
  });

  it('refuses to issue an invoice whose roof revision changed after drafting', () => {
    const draftedFrom = [plane()];
    const invoice = { geometryFingerprint: geometryApprovalFingerprint(draftedFrom) };
    expect(invoiceGeometryState(invoice, [plane({ widthMm: 6100 })]).state).toBe('STALE');
    expect(invoiceReleaseBlocker(invoice, [plane({ widthMm: 6100 })])).toMatch(/roof geometry has changed/);
  });

  it('refuses to issue an invoice that never recorded a roof revision', () => {
    expect(invoiceGeometryState({ geometryFingerprint: null }, [plane()]).state).toBe('UNRECORDED');
    expect(invoiceReleaseBlocker({ geometryFingerprint: null }, [plane()])).toMatch(/does not record the roof revision/);
  });
});

describe('superseding a stale draft invoice', () => {
  const planes = [plane()];
  const draft = (over: { geometryFingerprint: string | null; status?: string }) => ({
    number: 'INV-0001',
    status: 'draft',
    ...over,
  });

  it('allows a draft that bills an older roof revision to be replaced', () => {
    const invoice = draft({ geometryFingerprint: geometryApprovalFingerprint([plane({ widthMm: 6100 })]) });
    expect(invoiceSupersedeBlocker(invoice, planes)).toBeNull();
  });

  it('refuses to supersede a draft that already bills the current revision', () => {
    const invoice = draft({ geometryFingerprint: geometryApprovalFingerprint(planes) });
    expect(invoiceSupersedeBlocker(invoice, planes)).toMatch(/Issue it instead/);
  });

  it('refuses to supersede an issued invoice', () => {
    const invoice = draft({ status: 'issued', geometryFingerprint: geometryApprovalFingerprint([plane({ widthMm: 6100 })]) });
    expect(invoiceSupersedeBlocker(invoice, planes)).toMatch(/not a draft invoice/);
  });

  it('prefers an accepted quote that still matches the roof', () => {
    const accepted = { id: 'accepted', status: 'accepted', geometryFingerprint: geometryApprovalFingerprint(planes) };
    const issued = { id: 'issued', status: 'issued', geometryFingerprint: geometryApprovalFingerprint(planes) };
    expect(currentInvoiceQuote([issued, accepted], planes)?.id).toBe('accepted');
  });

  it('never chooses a quote priced from a stale revision', () => {
    const stale = { id: 'stale', status: 'accepted', geometryFingerprint: geometryApprovalFingerprint([plane({ widthMm: 6100 })]) };
    const current = { id: 'current', status: 'issued', geometryFingerprint: geometryApprovalFingerprint(planes) };
    expect(currentInvoiceQuote([stale, current], planes)?.id).toBe('current');
  });
});

describe('stale open quotes', () => {
  const planes = [plane()];
  const quote = (over: { status: string; geometryFingerprint: string | null }) => ({
    id: 'quote-1',
    ...over,
  });

  it('reports an issued quote priced from an older revision', () => {
    const stale = quote({ status: 'issued', geometryFingerprint: geometryApprovalFingerprint([plane({ lengthMm: 4900 })]) });
    expect(staleOpenQuotes([stale], planes)).toEqual([stale]);
  });

  it('reports an accepted quote whose revision has since changed', () => {
    const stale = quote({ status: 'accepted', geometryFingerprint: null });
    expect(staleOpenQuotes([stale], planes)).toEqual([stale]);
  });

  it('leaves current, draft and declined quotes out of the attention list', () => {
    const quotes = [
      quote({ status: 'issued', geometryFingerprint: geometryApprovalFingerprint(planes) }),
      quote({ status: 'draft', geometryFingerprint: null }),
      quote({ status: 'declined', geometryFingerprint: null }),
    ];
    expect(staleOpenQuotes(quotes, planes)).toEqual([]);
  });
});

describe('approval in the order-grade gate', () => {
  it('reports the specific approval problem instead of the generic one', () => {
    const blockers = orderGradeBlockers([], EMPTY_CATALOGUE, 0, false, 'Approval is stale.');
    expect(blockers).toContain('Approval is stale.');
    expect(blockers).not.toContain('Operator approval has not been recorded.');
  });

  it('lets a stale approval block a job that would otherwise be complete', () => {
    const planes = [plane()];
    const approvedFor = geometryApprovalFingerprint(planes);
    const record = job({
      operatorApproved: true,
      operatorApprovedAt: '2026-11-02T03:04:05.000Z',
      operatorApprovedFingerprint: approvedFor,
    });
    const params = {
      job: record,
      planes: planes.map((p, index) => ({ ...p, id: `plane-${index}`, jobId: record.id })),
      flashings: [],
      measurements: [],
      profile: null,
    };
    expect(computeJob(params).approval.state).toBe('CURRENT');
    expect(computeJob(params).orderBlockers).not.toContain(
      'The roof geometry changed after the operator approved it. Review the change and approve this revision before any manufacturing release.',
    );

    const edited = { ...params, planes: params.planes.map((p) => ({ ...p, widthMm: p.widthMm + 100 })) };
    expect(computeJob(edited).approval.state).toBe('STALE');
    expect(computeJob(edited).orderBlockers).toContain(
      'The roof geometry changed after the operator approved it. Review the change and approve this revision before any manufacturing release.',
    );
  });
});

/**
 * An approval names the roof revision and the calculation it covers. The fingerprint alone
 * cannot: two revisions can share a fingerprint while the layout cut from them differs, and a
 * recalculated snapshot leaves the fingerprint untouched. These are the rules that make the
 * record specific.
 */
describe('approval names the revision and the calculation', () => {
  const approved = (over: Partial<ApprovalRecord> = {}): ApprovalRecord => ({
    operatorApproved: true,
    operatorApprovedAt: '2026-11-30T01:00:00.000Z',
    operatorApprovedFingerprint: geometryApprovalFingerprint([plane()]),
    operatorApprovedRevisionId: 'rev-3',
    operatorApprovedSnapshotId: 'snap-9',
    ...over,
  });

  const binding = (over: Partial<ApprovalBinding> = {}): ApprovalBinding => ({
    acceptedRevisionId: 'rev-3',
    newestSnapshotId: 'snap-9',
    ...over,
  });

  it('accepts an approval whose revision and calculation are the current ones', () => {
    expect(approvalBindingBlocker(approved(), binding())).toBeNull();
  });

  it('refuses an approval that names no revision or no calculation', () => {
    expect(approvalBindingBlocker(approved({ operatorApprovedRevisionId: null }), binding())).toMatch(/revision/i);
    expect(approvalBindingBlocker(approved({ operatorApprovedSnapshotId: null }), binding())).toMatch(/calculation/i);
  });

  it('refuses an approval that names a revision the job has moved off', () => {
    expect(approvalBindingBlocker(approved(), binding({ acceptedRevisionId: 'rev-4' }))).toMatch(/rev-4/);
  });

  it('refuses an approval whose calculation has been recalculated since', () => {
    expect(approvalBindingBlocker(approved(), binding({ newestSnapshotId: 'snap-10' }))).toMatch(/recalculated/i);
  });

  it('refuses an approval when the job has no accepted revision to tie it to', () => {
    expect(approvalBindingBlocker(approved(), binding({ acceptedRevisionId: null }))).toMatch(/accepted roof revision/i);
  });

  it('refuses an approval when no calculation has been recorded for the revision', () => {
    expect(approvalBindingBlocker(approved(), binding({ newestSnapshotId: null }))).toMatch(/calculation/i);
  });

  it('reports a stale approval through evaluateApproval when the binding is supplied', () => {
    expect(evaluateApproval(approved(), [plane()], binding()).state).toBe('CURRENT');
    const stale = evaluateApproval(approved(), [plane()], binding({ newestSnapshotId: 'snap-10' }));
    expect(stale.state).toBe('STALE');
    expect(stale.reason).toMatch(/recalculated/i);
  });

  it('keeps the fingerprint rule: an edited plane still makes the approval stale', () => {
    expect(evaluateApproval(approved(), [plane({ widthMm: 6100 })], binding()).state).toBe('STALE');
  });
});
