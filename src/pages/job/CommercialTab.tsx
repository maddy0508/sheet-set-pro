import { useMemo, useState } from 'react';
import { useStore } from '@/data/store';
import { isOrderGrade } from '@/domain/catalogue';
import { applyMargin, computeTotals, repriceLineStructure } from '@/domain/pricing';
import { formatAreaM2, formatCents, MM_PER_M } from '@/domain/units';
import type { DocLine, Quote } from '@/data/types';
import { Badge, Card, Field, Modal, Notice, Stat, UnitInput } from '@/ui';
import { BrandLogo } from '@/ui/BrandLogo';
import { DocPreview } from '@/ui/DocPreview';
import { IconAlert, IconCheck, IconDoc } from '@/ui/icons';
import { quoteDocument } from '@/lib/document';
import { downloadPdf } from '@/lib/pdf';
import { quoteGeometryState } from '@/domain/approval';
import type { JobTabProps } from './types';

export function CommercialTab({ job, planes, computation, profile }: JobTabProps) {
  const { state, actions } = useStore();
  const company = state.company;
  const estimates = state.estimates.filter((e) => e.jobId === job.id);
  const quotes = state.quotes.filter((q) => q.jobId === job.id);
  const customer = state.customers.find((c) => c.id === job.customerId);
  const quoteStates = new Map(quotes.map((quote) => [quote.id, quoteGeometryState(quote, planes)]));
  const staleQuotes = quotes.filter((quote) => quoteStates.get(quote.id)?.state === 'STALE');

  const [marginBp, setMarginBp] = useState(String(company.defaultMarginBp));
  const [showPreview, setShowPreview] = useState(false);
  const [pdfError, setPdfError] = useState('');
  const [pdfNotice, setPdfNotice] = useState('');
  const [issueError, setIssueError] = useState('');
  const [quoteActionError, setQuoteActionError] = useState('');
  const [repriceNotice, setRepriceNotice] = useState('');
  const [previewQuoteId, setPreviewQuoteId] = useState<string | null>(null);
  const [validUntil, setValidUntil] = useState(() => {
    const date = new Date();
    date.setDate(date.getDate() + 30);
    return date.toISOString().slice(0, 10);
  });

  const margin = Number(marginBp) || 0;
  const areaM2Micro = Math.round((computation.areaMm2 / (MM_PER_M * MM_PER_M)) * 1_000_000);
  const labourCents = Math.round((areaM2Micro * company.labourRateCentsPerM2) / 1_000_000);

  const sellLines: DocLine[] = useMemo(
    () =>
      computation.bom.lines.map((line) => ({
        key: line.key,
        description: line.description,
        qtyMicro: line.quantityMicro,
        unit: line.unit,
        unitPriceCents: applyMargin(line.unitPriceCents, margin),
        isPlaceholder: line.isPlaceholder,
      })),
    [computation.bom.lines, margin],
  );

  const materialTotals = computeTotals(
    sellLines.map((line) => ({ qtyMicro: line.qtyMicro, unitPriceCents: line.unitPriceCents })),
    { gstRateBp: company.gstRateBp, gstApplied: company.gstRegistered === true },
  );

  const labourLine: DocLine = {
    key: 'labour',
    description: 'Installation labour',
    qtyMicro: areaM2Micro,
    unit: 'm²',
    unitPriceCents: company.labourRateCentsPerM2,
    isPlaceholder: false,
  };
  const pricedLines = [...sellLines, labourLine];
  const allTotals = computeTotals(
    pricedLines.map((line) => ({ qtyMicro: line.qtyMicro, unitPriceCents: line.unitPriceCents })),
    { gstRateBp: company.gstRateBp, gstApplied: company.gstRegistered === true },
  );
  const sellSubtotal = allTotals.subtotalCents;
  const gstCents = allTotals.gstCents;

  const catalogueVerified = profile ? isOrderGrade(profile) : false;
  const quoteBlocker = computation.approval.state === 'CURRENT' ? null : computation.approval.reason;
  const saveQuotePdf = (quoteId: string) => {
    const quote = quotes.find((candidate) => candidate.id === quoteId);
    if (!quote) return;
    setPdfError('');
    setPdfNotice('');
    void downloadPdf(quoteDocument({ quote, job, customer, company, catalogueVerified }))
      .then(() => setPdfNotice(`Quote ${quote.number} saved as a PDF.`))
      .catch((error: unknown) => {
        setPdfError(error instanceof Error ? error.message : 'The PDF could not be produced.');
      });
  };

  const latestEstimate = estimates[0];
  const latestQuote = quotes[0];
  const previewQuote = quotes.find((q) => q.id === previewQuoteId) ?? null;
  const previewDoc = previewQuote
    ? quoteDocument({ quote: previewQuote, job, customer, company, catalogueVerified })
    : null;

  const repriceQuote = (quote: Quote) => {
    const lines = repriceLineStructure(quote.lines, pricedLines);
    const result = actions.repriceQuote(quote.id, lines, margin);
    if (!result.ok) {
      setQuoteActionError(result.message ?? 'The quote could not be re-priced.');
      setRepriceNotice('');
      return;
    }
    setQuoteActionError('');
    setRepriceNotice(
      `Estimate revision ${result.estimate?.revision ?? ''} saved from quote ${quote.number} at the current roof revision. The original quote is unchanged; issue the new revision when ready.`,
    );
  };

  return (
    <div className="grid" style={{ gap: 16 }}>
      <div className="grid grid-4">
        <Stat label="Sell price" value={formatCents(sellSubtotal + gstCents)} hint={company.gstRegistered === true ? 'Including GST' : 'GST not applied'} />
        <Stat label="Material" value={formatCents(materialTotals.subtotalCents)} hint={`${sellLines.length} priced lines`} />
        <Stat label="Labour" value={formatCents(labourCents)} hint={`${formatAreaM2(computation.areaMm2)} at ${formatCents(company.labourRateCentsPerM2)}/m²`} />
        <Stat accent label="Margin" value={`${(margin / 100).toFixed(2)}%`} hint="Applied per line, recorded on the revision" />
      </div>

      {company.gstRegistered === null && (
        <Notice tone="warn" icon={<IconAlert />}>
          GST registration is not confirmed, so quotes and invoices are produced without GST. Confirm the business tax
          status in <strong>Settings</strong> before issuing a tax document.
        </Notice>
      )}

      {quoteActionError && (
        <Notice tone="warn" icon={<IconAlert />}>
          {quoteActionError}
        </Notice>
      )}

      {repriceNotice && (
        <Notice tone="ok" icon={<IconCheck />}>
          {repriceNotice}
        </Notice>
      )}

      <div className="grid grid-sidebar">
        <Card
          title="Build estimate"
          subtitle="Priced from the current bill of materials"
          action={
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => actions.saveEstimate(job.id, pricedLines, margin, 0)}
              disabled={sellLines.length === 0}
            >
              Save revision
            </button>
          }
          tight
        >
          {sellLines.length === 0 ? (
            <div className="empty">
              <strong>No priced lines</strong>
              <p>Complete the roof and product specification to price this job.</p>
            </div>
          ) : (
            <div className="table-wrap">
              <table className="data stack">
                <thead>
                  <tr>
                    <th>Item</th>
                    <th className="num">Qty</th>
                    <th className="num">Rate</th>
                    <th className="num">Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {pricedLines.map((line, index) => (
                    <tr key={line.key}>
                      <td>
                        <span className="cell-strong">{line.description}</span>
                        {line.isPlaceholder && <span className="cell-sub">Unverified specification</span>}
                      </td>
                      <td className="num" data-label="Qty">
                        {(line.qtyMicro / 1_000_000).toLocaleString('en-AU', { maximumFractionDigits: 2 })} {line.unit}
                      </td>
                      <td className="num" data-label="Rate">{formatCents(line.unitPriceCents)}</td>
                      <td className="num" data-label="Amount">{formatCents(allTotals.lineAmountsCents[index])}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="card-foot">
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <span className="small faint">Margin</span>
              <div style={{ width: 90 }}>
                <UnitInput unit="bp" value={marginBp} onChange={(e) => setMarginBp(e.target.value)} />
              </div>
            </div>
            <div style={{ textAlign: 'right' }}>
              <div className="small faint">Subtotal {formatCents(sellSubtotal)}</div>
              <div style={{ fontWeight: 700, fontSize: 16 }}>{formatCents(sellSubtotal + gstCents)}</div>
            </div>
          </div>
        </Card>

        <div className="grid" style={{ gap: 16 }}>
          <Card title="Issue quote" subtitle="Issued quotes are locked and hash-stamped">
            {latestEstimate ? (
              <div className="grid" style={{ gap: 12 }}>
                <div className="small muted">
                  Revision {latestEstimate.revision} · {formatCents(latestEstimate.totals.totalCents)}
                </div>
                {quoteBlocker && (
                  <Notice tone={computation.approval.state === 'STALE' ? 'warn' : 'info'} icon={<IconAlert />}>
                    <strong>Quote release is locked.</strong> {quoteBlocker}
                  </Notice>
                )}
                <Field label="Valid until">
                  <UnitInput unit="" value={validUntil} onChange={(e) => setValidUntil(e.target.value)} />
                </Field>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={Boolean(quoteBlocker)}
                  onClick={() => {
                    const result = actions.issueQuote(job.id, latestEstimate.id, validUntil);
                    setIssueError(result.ok ? '' : (result.message ?? 'The quote was not issued.'));
                  }}
                >
                  <IconDoc size={14} />
                  Issue quote
                </button>
                {issueError && (
                  <Notice tone="danger" icon={<IconAlert />}>
                    {issueError}
                  </Notice>
                )}
              </div>
            ) : (
              <div className="small muted">Save an estimate revision first.</div>
            )}
          </Card>

          <Card title="Revisions" subtitle="Full history retained">
            {estimates.length === 0 ? (
              <div className="small muted">No estimates saved.</div>
            ) : (
              <div className="grid" style={{ gap: 8 }}>
                {estimates.slice(0, 5).map((estimate) => (
                  <div key={estimate.id} style={{ display: 'flex', justifyContent: 'space-between', gap: 10, alignItems: 'center' }}>
                    <div>
                      <div className="small" style={{ fontWeight: 600 }}>Revision {estimate.revision}</div>
                      <div className="small faint mono">{estimate.fingerprint.slice(0, 10)}</div>
                    </div>
                    <span className="nums small">{formatCents(estimate.totals.totalCents)}</span>
                  </div>
                ))}
              </div>
            )}
          </Card>
        </div>
      </div>

      {pdfError && (
        <Notice tone="danger" icon={<IconAlert />}>
          The document could not be produced: {pdfError}
        </Notice>
      )}
      {pdfNotice && (
        <Notice tone="ok" icon={<IconCheck />}>
          {pdfNotice} Check your downloads folder.
        </Notice>
      )}

      {staleQuotes.length > 0 && (
        <Notice tone="warn" icon={<IconAlert />}>
          <strong>
            {staleQuotes.length === 1
              ? `Quote ${staleQuotes[0].number} was`
              : `${staleQuotes.length} quotes were`}{' '}
            priced from a different roof revision.
          </strong>{' '}
          The roof has changed since then, so issue a new quote from the current revision before accepting or
          invoicing the old one. <strong>Re-price</strong> carries the quote's line order and unit rates onto the current
          geometry as a new estimate revision, leaving the old quote untouched.
        </Notice>
      )}

      <Card title="Quotes" subtitle="Customer-facing offers" tight>
        {quotes.length === 0 ? (
          <div className="empty">
            <strong>No quote issued</strong>
            <p>Save an estimate revision, then issue it as a quote. Issued quotes cannot be edited.</p>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>Quote</th>
                  <th>Roof</th>
                  <th>Issued</th>
                  <th>Valid until</th>
                  <th className="num">Total</th>
                  <th>Status</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {quotes.map((quote) => (
                  <tr key={quote.id}>
                    <td>
                      <span className="cell-strong">{quote.number}</span>
                      <span className="cell-sub mono">{quote.fingerprint.slice(0, 10)}</span>
                    </td>
                    <td>
                      {quoteStates.get(quote.id)?.state === 'STALE' ? (
                        <span title={quoteStates.get(quote.id)?.reason}>
                          <Badge tone="warn">Changed</Badge>
                        </span>
                      ) : quoteStates.get(quote.id)?.state === 'UNRECORDED' ? (
                        <span className="small faint" title={quoteStates.get(quote.id)?.reason}>
                          Unrecorded
                        </span>
                      ) : (
                        <span title={quoteStates.get(quote.id)?.reason}>
                          <Badge tone="ok">Current</Badge>
                        </span>
                      )}
                    </td>
                    <td className="small">
                      {quote.issuedAt ? new Date(quote.issuedAt).toLocaleDateString('en-AU') : '—'}
                    </td>
                    <td className="small">{quote.validUntil ?? '—'}</td>
                    <td className="num">{formatCents(quote.totals.totalCents)}</td>
                    <td>
                      <Badge tone={quote.status === 'accepted' ? 'ok' : quote.status === 'declined' ? 'danger' : 'cyan'}>
                        {quote.status}
                      </Badge>
                    </td>
                    <td className="actions">
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => {
                          setPreviewQuoteId(quote.id);
                          setShowPreview(true);
                        }}
                      >
                        Preview
                      </button>
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => saveQuotePdf(quote.id)}>
                        PDF
                      </button>
                      {quoteStates.get(quote.id)?.state !== 'CURRENT' && (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          title="Create a new estimate at the current roof using this quote's line order and unit rates"
                          onClick={() => repriceQuote(quote)}
                        >
                          Re-price
                        </button>
                      )}
                      {quote.status === 'issued' && (
                        <>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            title={quoteStates.get(quote.id)?.reason}
                            onClick={() => {
                              const result = actions.setQuoteStatus(quote.id, 'accepted');
                              setQuoteActionError(result.ok ? '' : result.message ?? 'The quote was not accepted.');
                            }}
                          >
                            Accept
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() => {
                              const result = actions.setQuoteStatus(quote.id, 'declined');
                              setQuoteActionError(result.ok ? '' : result.message ?? 'The quote was not declined.');
                            }}
                          >
                            Decline
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {latestQuote?.status === 'accepted' && (
        <Notice tone="ok" icon={<IconCheck />}>
          Quote {latestQuote.number} has been accepted. The job is ready to invoice from the Billing tab.
        </Notice>
      )}

      <Modal
        open={showPreview && previewQuote !== null}
        title={`Quote ${previewQuote?.number ?? ''}`}
        subtitle="Exactly what the customer receives"
        onClose={() => setShowPreview(false)}
        wide
        footer={
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            <button type="button" className="btn btn-secondary" onClick={() => setShowPreview(false)}>
              Close
            </button>
            {previewQuote && (
              <button type="button" className="btn btn-primary" onClick={() => saveQuotePdf(previewQuote.id)}>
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
                <strong>{previewDoc.heading} {previewDoc.number}</strong>
                <br />
                Issued {previewDoc.issuedAt ? new Date(previewDoc.issuedAt).toLocaleDateString('en-AU') : '—'}
                <br />
                Valid until {previewDoc.validUntil ?? '—'}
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
                <span>Total</span>
                <span>{formatCents(previewDoc.totals.totalCents)}</span>
              </div>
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
              <br />
              Document fingerprint {previewDoc.fingerprint || 'draft, not issued'}.
            </div>
          </div>
          </DocPreview>
        )}
      </Modal>
    </div>
  );
}
