import { useMemo, useState } from 'react';
import { useStore } from '@/data/store';
import { isOrderGrade } from '@/domain/catalogue';
import { formatCents } from '@/domain/units';
import { Badge, Card, EmptyState, Field, Modal, Notice, SelectInput, Stat, TextInput, UnitInput } from '@/ui';
import { BrandLogo } from '@/ui/BrandLogo';
import { DocPreview } from '@/ui/DocPreview';
import { IconAlert, IconCash, IconCheck, IconDoc } from '@/ui/icons';
import { invoiceDocument } from '@/lib/document';
import { currentInvoiceQuote, invoiceGeometryState, invoiceReleaseBlocker } from '@/domain/approval';
import { invoicePaymentState } from '@/domain/commercial';
import { downloadPdf } from '@/lib/pdf';
import type { Invoice } from '@/data/types';
import type { JobTabProps } from './types';

export function BillingTab({ job, profile }: JobTabProps) {
  const { state, actions } = useStore();
  const invoices = state.invoices.filter((i) => i.jobId === job.id);
  const payments = state.payments.filter((p) => p.jobId === job.id);
  const quotes = state.quotes.filter((q) => q.jobId === job.id);
  const customer = state.customers.find((c) => c.id === job.customerId);
  const company = state.company;

  const [showPayment, setShowPayment] = useState(false);
  const [paymentDraft, setPaymentDraft] = useState({
    amount: '',
    method: 'bank_transfer' as 'bank_transfer' | 'cash' | 'card' | 'cheque' | 'other',
    reference: '',
    receivedAt: new Date().toISOString().slice(0, 10),
  });
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const [feedback, setFeedback] = useState('');
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [pdfError, setPdfError] = useState('');
  const [pdfNotice, setPdfNotice] = useState('');
  const [allocate, setAllocate] = useState({ paymentId: '', invoiceId: '', amount: '' });

  const allocationSums = useMemo(() => {
    const byInvoice = new Map<string, number>();
    const byPayment = new Map<string, number>();
    for (const allocation of state.allocations) {
      byInvoice.set(allocation.invoiceId, (byInvoice.get(allocation.invoiceId) ?? 0) + allocation.amountCents);
      byPayment.set(allocation.paymentId, (byPayment.get(allocation.paymentId) ?? 0) + allocation.amountCents);
    }
    return { byInvoice, byPayment };
  }, [state.allocations]);

  const issuedInvoices = invoices.filter((i) => i.status === 'issued');
  const invoicedTotal = issuedInvoices.reduce((sum, invoice) => sum + invoice.totals.totalCents, 0);
  const paidTotal = issuedInvoices.reduce((sum, invoice) => sum + (allocationSums.byInvoice.get(invoice.id) ?? 0), 0);
  const outstandingTotal = invoicedTotal - paidTotal;
  const openPayments = payments.filter((payment) => payment.amountCents - (allocationSums.byPayment.get(payment.id) ?? 0) > 0);
  const openInvoices = issuedInvoices.filter((invoice) => invoice.totals.totalCents - (allocationSums.byInvoice.get(invoice.id) ?? 0) > 0);
  // Payments are newest first, so the one just recorded is the default: record then allocate is
  // one tap. The invoice is only pre-selected when there is exactly one to choose from.
  const paymentId = allocate.paymentId || openPayments[0]?.id || '';
  const invoiceId = allocate.invoiceId || (openInvoices.length === 1 ? openInvoices[0].id : '');
  const suggestedCents = (() => {
    const payment = openPayments.find((candidate) => candidate.id === paymentId);
    const invoice = openInvoices.find((candidate) => candidate.id === invoiceId);
    if (!payment || !invoice) return 0;
    const paymentLeft = payment.amountCents - (allocationSums.byPayment.get(payment.id) ?? 0);
    const invoiceLeft = invoice.totals.totalCents - (allocationSums.byInvoice.get(invoice.id) ?? 0);
    return Math.max(0, Math.min(paymentLeft, invoiceLeft));
  })();
  const balanceOf = (invoice: Invoice): number => {
    const allocated = allocationSums.byInvoice.get(invoice.id) ?? 0;
    if (invoice.status === 'voided' || invoice.status === 'superseded') return 0;
    if (invoice.status === 'issued') return invoice.totals.totalCents - allocated;
    return invoice.totals.totalCents;
  };
  const previewInvoice = invoices.find((i) => i.id === previewId) ?? null;
  const previewDoc = previewInvoice
    ? invoiceDocument({
        invoice: previewInvoice,
        job,
        customer,
        company,
        catalogueVerified: profile ? isOrderGrade(profile) : false,
        balanceCents: balanceOf(previewInvoice),
      })
    : null;
  const jobPlanes = state.planes.filter((plane) => plane.jobId === job.id);
  const invoiceQuote = currentInvoiceQuote(quotes, jobPlanes) ?? quotes.find((q) => q.status === 'accepted') ?? quotes[0] ?? null;
  const revisionByInvoice = new Map(invoices.map((invoice) => [invoice.id, invoiceGeometryState(invoice, jobPlanes)]));
  const liveInvoices = invoices.filter((invoice) => invoice.status !== 'superseded' && invoice.status !== 'voided');
  const staleInvoices = liveInvoices.filter((invoice) => revisionByInvoice.get(invoice.id)?.state === 'STALE');
  const unrecordedInvoices = liveInvoices.filter((invoice) => revisionByInvoice.get(invoice.id)?.state === 'UNRECORDED');

  const saveInvoicePdf = (invoiceId: string) => {
    const invoice = invoices.find((candidate) => candidate.id === invoiceId);
    if (!invoice) return;
    const balanceCents = balanceOf(invoice);
    setPdfError('');
    setPdfNotice('');
    void downloadPdf(
      invoiceDocument({
        invoice,
        job,
        customer,
        company,
        catalogueVerified: profile ? isOrderGrade(profile) : false,
        balanceCents,
      }),
    )
      .then(() => setPdfNotice(`Invoice ${invoice.number} saved as a PDF.`))
      .catch((error: unknown) => {
        setPdfError(error instanceof Error ? error.message : 'The PDF could not be produced.');
      });
  };

  const openPaymentForm = () => {
    setIdempotencyKey(crypto.randomUUID());
    setFeedback('');
    setShowPayment(true);
  };

  const recordPayment = () => {
    const amount = Math.round(Number(paymentDraft.amount) * 100);
    if (!Number.isFinite(amount) || amount <= 0) {
      setFeedback('Enter a payment amount greater than zero.');
      return;
    }
    const result = actions.addPayment(
      job.id,
      { amountCents: amount, method: paymentDraft.method, reference: paymentDraft.reference, receivedAt: paymentDraft.receivedAt },
      idempotencyKey,
    );
    if (!result.ok) {
      setFeedback(result.message ?? 'Payment was not recorded.');
      return;
    }
    setPaymentDraft({ amount: '', method: 'bank_transfer', reference: '', receivedAt: new Date().toISOString().slice(0, 10) });
    setShowPayment(false);
    setFeedback('');
  };

  const doAllocate = () => {
    const amount = Math.round(Number(allocate.amount.trim() === '' ? suggestedCents / 100 : allocate.amount) * 100);
    if (!paymentId || !invoiceId) {
      setFeedback('Choose a payment and an invoice.');
      return;
    }
    const result = actions.allocatePayment(paymentId, invoiceId, amount);
    setFeedback(result.ok ? '' : result.message ?? 'Allocation failed.');
    if (result.ok) setAllocate({ paymentId: '', invoiceId: '', amount: '' });
  };

  return (
    <div className="grid" style={{ gap: 16 }}>
      {pdfNotice && (
        <Notice tone="ok" icon={<IconCheck />}>
          {pdfNotice} Check your downloads folder.
        </Notice>
      )}
      {pdfError && (
        <Notice tone="danger" icon={<IconAlert />}>
          The document could not be produced: {pdfError}
        </Notice>
      )}
      {feedback && (
        <Notice tone="warn" icon={<IconAlert />}>
          {feedback}
        </Notice>
      )}
      {staleInvoices.length > 0 && (
        <Notice tone="warn" icon={<IconAlert />}>
          {staleInvoices.map((invoice) => invoice.number).join(', ')} bills a roof revision that has changed. Supersede
          the stale draft to draft a replacement from the current quote.
        </Notice>
      )}
      {unrecordedInvoices.length > 0 && (
        <Notice tone="warn" icon={<IconAlert />}>
          {unrecordedInvoices.map((invoice) => invoice.number).join(', ')} does not record the roof revision it bills.
          Supersede the draft to draft a replacement from the current quote.
        </Notice>
      )}

      <div className="grid grid-4">
        <Stat label="Invoiced" value={formatCents(invoicedTotal)} hint={`${issuedInvoices.length} issued`} />
        <Stat label="Received" value={formatCents(paidTotal)} hint={`${payments.length} payments`} />
        <Stat accent label="Outstanding" value={formatCents(outstandingTotal)} hint="Issued less allocated" />
        <Stat label="Draft invoices" value={invoices.filter((i) => i.status === 'draft').length} hint="Not yet issued" />
      </div>

      {company.gstRegistered === null && (
        <Notice tone="warn" icon={<IconAlert />}>
          GST registration is not confirmed. Invoices are issued without GST and without &ldquo;tax invoice&rdquo; wording.
          The setting at issue time is stored on the invoice and never rewritten.
        </Notice>
      )}

      <Card
        title="Invoices"
        subtitle="Issued invoices are immutable; voiding preserves the record"
        tight
        action={
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => {
              const result = actions.createInvoice(job.id, invoiceQuote?.id ?? null);
              if (!result.ok) setFeedback(result.message ?? 'The invoice was not drafted.');
            }}
            disabled={quotes.length === 0}
          >
            <IconDoc size={13} />
            Draft invoice
          </button>
        }
      >
        {invoices.length === 0 ? (
          <EmptyState
            title="No invoices"
            description={
              quotes.length === 0
                ? 'Issue a quote before invoicing.'
                : 'Draft an invoice from the accepted quote, review it, then issue it.'
            }
          />
        ) : (
          <div className="table-wrap">
            <table className="data stack">
              <thead>
                <tr>
                  <th>Invoice</th>
                  <th>Issued</th>
                  <th className="num">Total</th>
                  <th className="num">Allocated</th>
                  <th className="num">Balance</th>
                  <th>Status</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {invoices.map((invoice) => {
                  const allocated = allocationSums.byInvoice.get(invoice.id) ?? 0;
                  const payment = invoicePaymentState(invoice, state.allocations);
                  const revision = revisionByInvoice.get(invoice.id);
                  const releaseBlocker = invoiceReleaseBlocker(invoice, jobPlanes);
                  return (
                    <tr key={invoice.id}>
                      <td>
                        <span className="cell-strong">{invoice.number}</span>
                        {invoice.quoteId && <span className="cell-sub">from quote</span>}
                      </td>
                      <td className="small" data-label="Issued">
                        {invoice.issuedAt
                          ? new Date(invoice.issuedAt).toLocaleDateString('en-AU')
                          : invoice.status === 'superseded'
                            ? 'Superseded draft'
                            : 'Draft'}
                      </td>
                      <td className="num" data-label="Total">
                          {formatCents(invoice.totals.totalCents)}
                        </td>
                      <td className="num" data-label="Allocated">
                          {formatCents(allocated)}
                        </td>
                      <td className="num" data-label="Balance">
                          {formatCents(balanceOf(invoice))}
                        </td>
                      <td>
                        <Badge
                          tone={
                            invoice.status === 'issued'
                              ? 'warn'
                              : invoice.status === 'voided'
                                ? 'danger'
                                : invoice.status === 'superseded'
                                  ? 'neutral'
                                  : 'neutral'
                          }
                        >
                          {invoice.status}
                        </Badge>
                        {invoice.status === 'issued' && (
                          <span style={{ marginLeft: 6 }}>
                            <Badge tone={payment === 'paid' ? 'ok' : payment === 'part_paid' ? 'info' : 'warn'}>
                              {payment === 'paid' ? 'paid' : payment === 'part_paid' ? 'part paid' : 'unpaid'}
                            </Badge>
                          </span>
                        )}
                        {revision && revision.state !== 'CURRENT' && (
                          <span title={revision.reason} style={{ marginLeft: 6 }}>
                            <Badge tone={revision.state === 'STALE' ? 'warn' : 'neutral'}>
                              {revision.state === 'STALE' ? 'Roof changed' : 'Revision unrecorded'}
                            </Badge>
                          </span>
                        )}
                      </td>
                      <td className="actions">
                        {invoice.status === 'draft' && (
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={Boolean(releaseBlocker)}
                            title={releaseBlocker ?? undefined}
                            onClick={() => {
                              const result = actions.issueInvoice(invoice.id);
                              setFeedback(result.ok ? '' : (result.message ?? 'The invoice was not issued.'));
                            }}
                          >
                            Issue
                          </button>
                        )}
                        {invoice.status === 'draft' && releaseBlocker && (
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            title="Draft a replacement from the current quote and keep this draft on record"
                            onClick={() => {
                              const result = actions.supersedeInvoice(invoice.id, invoiceQuote?.id ?? null);
                              setFeedback(result.ok ? '' : (result.message ?? 'The invoice was not superseded.'));
                            }}
                          >
                            Supersede
                          </button>
                        )}
                        {invoice.status !== 'draft' && (
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() => {
                              setPreviewId(invoice.id);
                            }}
                          >
                            Preview
                          </button>
                        )}
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => saveInvoicePdf(invoice.id)}>
                          PDF
                        </button>
                        {invoice.status === 'issued' && (
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() => {
                              const reason = prompt('Reason for voiding this invoice?');
                              if (reason === null) return;
                              const result = actions.voidInvoice(invoice.id, reason);
                              setFeedback(result.ok ? '' : (result.message ?? 'The invoice was not voided.'));
                            }}
                          >
                            Void
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <div className="grid grid-2">
        <Card
          title="Payments"
          subtitle="Idempotent: a repeated submission is rejected, not duplicated"
          tight
          action={
            <button type="button" className="btn btn-secondary btn-sm" onClick={openPaymentForm}>
              <IconCash size={13} />
              Record payment
            </button>
          }
        >
          {payments.length === 0 ? (
            <div className="empty">
              <strong>No payments</strong>
              <p>Record money received against this job, then allocate it to an invoice.</p>
            </div>
          ) : (
            <div className="table-wrap">
              <table className="data stack">
                <thead>
                  <tr>
                    <th>Received</th>
                    <th>Method</th>
                    <th className="num">Amount</th>
                    <th className="num">Allocated</th>
                  </tr>
                </thead>
                <tbody>
                  {payments.map((payment) => (
                    <tr key={payment.id}>
                      <td className="small" data-label="Received">
                        {new Date(payment.receivedAt).toLocaleDateString('en-AU')}
                      </td>
                      <td className="small" data-label="Method">
                        {payment.method.replace(/_/g, ' ')}
                      </td>
                      <td className="num" data-label="Amount">
                        {formatCents(payment.amountCents)}
                      </td>
                      <td className="num" data-label="Allocated">
                        {formatCents(allocationSums.byPayment.get(payment.id) ?? 0)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        <Card title="Allocate a payment" subtitle="Allocations can never exceed the payment or the invoice">
          <div className="grid" style={{ gap: 12 }}>
            <Field label="Payment">
              <SelectInput value={paymentId} onChange={(e) => setAllocate({ ...allocate, paymentId: e.target.value })}>
                <option value="">Select payment…</option>
                {openPayments.map((payment) => {
                  const remaining = payment.amountCents - (allocationSums.byPayment.get(payment.id) ?? 0);
                  return (
                    <option key={payment.id} value={payment.id}>
                      {new Date(payment.receivedAt).toLocaleDateString('en-AU')} · {formatCents(remaining)} unallocated
                    </option>
                  );
                })}
              </SelectInput>
            </Field>
            <Field label="Invoice">
              <SelectInput value={invoiceId} onChange={(e) => setAllocate({ ...allocate, invoiceId: e.target.value })}>
                <option value="">Select invoice…</option>
                {openInvoices.map((invoice) => (
                  <option key={invoice.id} value={invoice.id}>
                    {invoice.number} · {formatCents(invoice.totals.totalCents - (allocationSums.byInvoice.get(invoice.id) ?? 0))} outstanding
                  </option>
                ))}
              </SelectInput>
            </Field>
            <Field label="Amount">
              <UnitInput
                unit="$"
                value={allocate.amount === '' && suggestedCents > 0 ? (suggestedCents / 100).toFixed(2) : allocate.amount}
                onChange={(e) => setAllocate({ ...allocate, amount: e.target.value })}
              />
            </Field>
            <button type="button" className="btn btn-secondary" onClick={doAllocate} disabled={openInvoices.length === 0 || openPayments.length === 0}>
              Allocate
            </button>
          </div>
        </Card>
      </div>

      <Modal
        open={showPayment}
        title="Record payment"
        subtitle="A payment is a fact about money received, not a change to the invoice."
        onClose={() => setShowPayment(false)}
        footer={
          <>
            <button type="button" className="btn btn-secondary" onClick={() => setShowPayment(false)}>
              Cancel
            </button>
            <button type="button" className="btn btn-primary" onClick={recordPayment}>
              Record payment
            </button>
          </>
        }
      >
        <div className="grid" style={{ gap: 14 }}>
          <div className="form-row">
            <Field label="Amount">
              <UnitInput unit="$" value={paymentDraft.amount} onChange={(e) => setPaymentDraft({ ...paymentDraft, amount: e.target.value })} />
            </Field>
            <Field label="Received">
              <TextInput
                type="date"
                value={paymentDraft.receivedAt}
                onChange={(e) => setPaymentDraft({ ...paymentDraft, receivedAt: e.target.value })}
              />
            </Field>
          </div>
          <div className="form-row">
            <Field label="Method">
              <SelectInput
                value={paymentDraft.method}
                onChange={(e) => setPaymentDraft({ ...paymentDraft, method: e.target.value as typeof paymentDraft.method })}
              >
                <option value="bank_transfer">Bank transfer</option>
                <option value="cash">Cash</option>
                <option value="card">Card</option>
                <option value="cheque">Cheque</option>
                <option value="other">Other</option>
              </SelectInput>
            </Field>
            <Field label="Reference">
              <TextInput value={paymentDraft.reference} onChange={(e) => setPaymentDraft({ ...paymentDraft, reference: e.target.value })} />
            </Field>
          </div>
          <div className="small faint">
            Allocated to invoice {customer ? `for ${customer.name}` : ''}. Duplicate submissions are blocked by the
            idempotency key.
          </div>
        </div>
      </Modal>

      <Modal
        open={previewInvoice !== null}
        title={`Invoice ${previewInvoice?.number ?? ''}`}
        onClose={() => setPreviewId(null)}
        wide
        footer={
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            <button type="button" className="btn btn-secondary" onClick={() => setPreviewId(null)}>
              Close
            </button>
            {previewInvoice && (
              <button type="button" className="btn btn-primary" onClick={() => saveInvoicePdf(previewInvoice.id)}>
                <IconDoc size={14} />
                Download PDF
              </button>
            )}
          </div>
        }
      >
        {previewDoc && (
          <DocPreview>
          <div className="doc-preview">
            <div className="doc-head">
              <div>
                <BrandLogo src={previewDoc.business.logoDataUrl} />
                <h2>{previewDoc.business.name}</h2>
                <div className="small" style={{ marginTop: 4, color: '#4d5c69' }}>
                  {previewDoc.business.detail.map((line) => (
                    <div key={line}>{line}</div>
                  ))}
                </div>
              </div>
              <div className="doc-meta">
                <strong>
                  {previewDoc.heading} {previewDoc.number}
                </strong>
                <br />
                Issued {previewDoc.issuedAt ? new Date(previewDoc.issuedAt).toLocaleDateString('en-AU') : '—'}
                <br />
                Due {previewDoc.dueDate ? new Date(previewDoc.dueDate).toLocaleDateString('en-AU') : '—'}
              </div>
            </div>
            <div style={{ marginBottom: 12 }}>
              <strong>{previewDoc.customer.name}</strong>
              {previewDoc.customer.detail.map((line) => (
                <div key={line} style={{ color: '#4d5c69' }}>
                  {line}
                </div>
              ))}
            </div>
            <table className="doc-table">
              <thead>
                <tr>
                  <th>Description</th>
                  <th className="num">Qty</th>
                  <th className="num">Rate</th>
                  <th className="num">Amount</th>
                </tr>
              </thead>
              <tbody>
                {previewDoc.lines.map((line, index) => (
                  <tr key={`${line.description}-${index}`}>
                    <td>{line.description}</td>
                    <td className="num">
                      {(line.qtyMicro / 1_000_000).toLocaleString('en-AU', { maximumFractionDigits: 2 })} {line.unit}
                    </td>
                    <td className="num">{formatCents(line.unitPriceCents)}</td>
                    <td className="num">{formatCents(line.amountCents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="doc-totals">
              <div>
                <span>Subtotal</span>
                <span>{formatCents(previewDoc.totals.subtotalCents)}</span>
              </div>
              <div>
                <span>GST {previewDoc.totals.gstApplied ? `(${(previewDoc.totals.gstRateBp / 100).toFixed(2)}%)` : '(not applied)'}</span>
                <span>{formatCents(previewDoc.totals.gstCents)}</span>
              </div>
              <div className="grand">
                <span>Total due</span>
                <span>{formatCents(previewDoc.totals.totalCents)}</span>
              </div>
              {previewDoc.balanceCents !== null && previewDoc.balanceCents !== previewDoc.totals.totalCents && (
                <div>
                  <span>Outstanding balance (current)</span>
                  <span>{formatCents(previewDoc.balanceCents)}</span>
                </div>
              )}
            </div>
            <div className="doc-stamp">
              {previewDoc.notes.map((note) => (
                <div key={note}>{note}</div>
              ))}
              {previewDoc.snapshot === 'legacy' && (
                <div>
                  This document was issued before snapshots were captured. It is rebuilt from the current records and may
                  differ from the copy the customer received.
                </div>
              )}
              {previewDoc.status.status === 'voided' && (
                <div>
                  <strong>VOIDED — {previewDoc.status.voidReason ?? 'no reason recorded'}. </strong>
                  This invoice is retained for the record and is not payable.
                </div>
              )}
              Document fingerprint {previewDoc.fingerprint || 'draft, not issued'}.
            </div>
          </div>
          </DocPreview>
        )}
      </Modal>
    </div>
  );
}
