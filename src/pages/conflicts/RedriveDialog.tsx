import { useState } from 'react';
import type { CommercialDiff, RederiveStrategy } from '@/domain/commercialRecovery';
import { STRATEGY_HELP, STRATEGY_LABEL } from '@/domain/commercialRecovery';
import { formatCents } from '@/domain/units';
import { Badge, Modal, Notice, SelectInput } from '@/ui';
import { IconAlert, IconCheck } from '@/ui/icons';

/**
 * The difference between the draft that was refused and the draft this job prices at now.
 *
 * The operator reads both sides before anything is written: quantities, rates, line totals, GST
 * and the grand total. Accepting saves a new estimate revision; cancelling leaves the refused
 * work on the device untouched.
 */

const qty = (micro: number | undefined) =>
  micro === undefined ? '—' : (micro / 1_000_000).toLocaleString('en-AU', { maximumFractionDigits: 3 });

const STATUS_LABEL: Record<CommercialDiff['lines'][number]['status'], string> = {
  unchanged: 'Same',
  quantity: 'Quantity changed',
  price: 'Rate changed',
  'quantity-and-price': 'Quantity and rate changed',
  added: 'New line',
  removed: 'No longer required',
};

const STATUS_TONE: Record<CommercialDiff['lines'][number]['status'], 'neutral' | 'warn' | 'info'> = {
  unchanged: 'neutral',
  quantity: 'warn',
  price: 'warn',
  'quantity-and-price': 'warn',
  added: 'info',
  removed: 'info',
};

const delta = (cents: number) => (cents === 0 ? 'no change' : `${cents > 0 ? '+' : '−'}${formatCents(Math.abs(cents))}`);

export function RedriveDialog({
  open,
  diff,
  busy,
  onClose,
  onAccept,
  onStrategy,
  strategy,
}: {
  open: boolean;
  diff: CommercialDiff | null;
  busy: boolean;
  strategy: RederiveStrategy;
  onClose: () => void;
  onAccept: () => void;
  onStrategy: (strategy: RederiveStrategy) => void;
}) {
  const [showSame, setShowSame] = useState(false);
  if (!open || !diff) return null;

  const visible = diff.lines.filter((line) => showSame || line.status !== 'unchanged');
  const unchanged = diff.lines.length - visible.length;

  return (
    <Modal
      open={open}
      title="Re-derive this draft"
      subtitle="The draft is rebuilt from the job as it stands now. Nothing is saved until you accept."
      onClose={onClose}
      wide
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" onClick={onAccept} disabled={busy || diff.blockers.length > 0}>
            {busy ? 'Saving…' : 'Accept and save as a new draft'}
          </button>
        </>
      }
    >
      <div className="grid" style={{ gap: 14 }}>
        <div className="small muted">
          <strong>{diff.before.label}</strong> → a new estimate revision, priced from the current roof, specification,
          labour rate and GST setting. The refused draft is kept as it was.
        </div>

        <label className="small" style={{ display: 'grid', gap: 6 }}>
          <span className="eyebrow">How to price it</span>
          <SelectInput value={strategy} onChange={(event) => onStrategy(event.target.value as RederiveStrategy)}>
            <option value="current-prices">{STRATEGY_LABEL['current-prices']}</option>
            <option value="preserve-rates">{STRATEGY_LABEL['preserve-rates']}</option>
          </SelectInput>
          <span className="faint">{STRATEGY_HELP[strategy]}</span>
        </label>

        {diff.blockers.length > 0 && (
          <Notice tone="danger" icon={<IconAlert />}>
            <strong>This draft cannot be rebuilt yet.</strong>
            <ul style={{ margin: '6px 0 0 16px' }}>
              {diff.blockers.map((blocker) => (
                <li key={blocker}>{blocker}</li>
              ))}
            </ul>
          </Notice>
        )}

        {diff.gst.changed && (
          <Notice tone="warn" icon={<IconAlert />}>
            GST treatment changed since this draft was priced:{' '}
            {diff.gst.beforeApplied
              ? diff.gst.beforeRateKnown
                ? `${(diff.gst.beforeRateBp / 100).toFixed(2)}% applied`
                : 'applied'
              : 'not applied'}{' '}
            →{' '}
            {diff.gst.afterApplied ? `${(diff.gst.afterRateBp / 100).toFixed(2)}% applied` : 'not applied'}.
          </Notice>
        )}

        {diff.blockers.length === 0 && !diff.changed && (
          <Notice tone="ok" icon={<IconCheck />}>
            The current job prices exactly as this draft did. Saving records it as a new revision without changing a
            number.
          </Notice>
        )}

        <div className="table-wrap">
          <table className="data stack">
            <thead>
              <tr>
                <th>Line</th>
                <th>Change</th>
                <th className="num">Qty</th>
                <th className="num">Rate</th>
                <th className="num">Amount</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((line) => (
                <tr key={line.key}>
                  <td data-label="Line">
                    <div>{line.description}</div>
                    <div className="small faint">{line.unit}</div>
                  </td>
                  <td data-label="Change">
                    <Badge tone={STATUS_TONE[line.status]}>{STATUS_LABEL[line.status]}</Badge>
                  </td>
                  <td className="num" data-label="Qty">
                    {line.before ? qty(line.before.qtyMicro) : '—'} → {line.after ? qty(line.after.qtyMicro) : '—'}
                  </td>
                  <td className="num" data-label="Rate">
                    {line.before ? formatCents(line.before.unitPriceCents) : '—'} →{' '}
                    {line.after ? formatCents(line.after.unitPriceCents) : '—'}
                  </td>
                  <td className="num" data-label="Amount">
                    {line.before ? formatCents(line.before.amountCents) : '—'} →{' '}
                    {line.after ? formatCents(line.after.amountCents) : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {unchanged > 0 && (
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowSame((current) => !current)}>
            {showSame
              ? `Hide ${unchanged} unchanged line${unchanged === 1 ? '' : 's'}`
              : `Show ${unchanged} unchanged line${unchanged === 1 ? '' : 's'}`}
          </button>
        )}

        <div className="grid" style={{ gap: 6 }}>
          <Row label="Labour" before={formatCents(diff.labour.beforeCents)} after={formatCents(diff.labour.afterCents)} />
          <Row
            label="Subtotal"
            before={formatCents(diff.totals.before.subtotalCents)}
            after={formatCents(diff.totals.after.subtotalCents)}
            note={delta(diff.totals.subtotalDeltaCents)}
          />
          <Row
            label={diff.totals.after.gstCents > 0 ? 'GST' : 'GST (not applied)'}
            before={formatCents(diff.totals.before.gstCents)}
            after={formatCents(diff.totals.after.gstCents)}
            note={delta(diff.totals.gstDeltaCents)}
          />
          <Row
            label="Total"
            before={formatCents(diff.totals.before.totalCents)}
            after={formatCents(diff.totals.after.totalCents)}
            note={delta(diff.totals.totalDeltaCents)}
            strong
          />
        </div>

        <p className="small faint" style={{ margin: 0 }}>
          Accepting saves a draft only. Issuing the quote still needs the roof approved and goes through the normal
          release checks, so nothing reaches the customer from this screen.
        </p>
      </div>
    </Modal>
  );
}

function Row({
  label,
  before,
  after,
  note,
  strong,
}: {
  label: string;
  before: string;
  after: string;
  note?: string;
  strong?: boolean;
}) {
  return (
    <div
      className="row-line"
      style={{ display: 'flex', gap: 12, alignItems: 'baseline', flexWrap: 'wrap', justifyContent: 'space-between' }}
    >
      <span className={strong ? 'strong' : 'small muted'}>{label}</span>
      <span className="small">
        {before} → <strong>{after}</strong>
        {note && note !== 'no change' && <span className="faint"> ({note})</span>}
      </span>
    </div>
  );
}
