import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useStore } from '@/data/store';
import { unresolvedConflicts, type QueuedConflict } from '@/data/conflicts';
import type { CommercialDiff, RederiveStrategy } from '@/domain/commercialRecovery';
import { formatAreaM2, formatCents } from '@/domain/units';
import { Badge, Card, EmptyState, Modal, PageHead } from '@/ui';
import { IconAlert, IconArrowRight } from '@/ui/icons';
import { RedriveDialog } from './conflicts/RedriveDialog';

/**
 * Where a refused offline change is recovered.
 *
 * The operator sees the change this device kept, the version the database holds, and why the
 * two could not be reconciled. Nothing here happens on its own: every outcome is a decision the
 * operator makes, and the preserved work is only thrown away when they say so.
 */

const KIND_LABEL: Record<QueuedConflict['kind'], string> = {
  revision: 'Revision conflict',
  stale: 'Stale calculation',
  validation: 'Rejected by the database',
};

const KIND_TONE: Record<QueuedConflict['kind'], 'warn' | 'danger' | 'info'> = {
  revision: 'warn',
  stale: 'info',
  validation: 'danger',
};

const KIND_HELP: Record<QueuedConflict['kind'], string> = {
  revision:
    'Another device saved a roof revision with the same number first. Both revisions are kept; only one can become the job’s roof.',
  stale:
    'This change was built from a calculation or roof that has since been replaced. It cannot be applied to the current roof as it stands.',
  validation:
    'The database rejected the contents of this change. Reapplying it unchanged would be rejected again.',
};

const when = (iso: string) => new Date(iso).toLocaleString('en-AU', { dateStyle: 'medium', timeStyle: 'short' });

function LocalSide({ conflict }: { conflict: QueuedConflict }) {
  const local = conflict.local;
  return (
    <div>
      <div className="eyebrow">Kept on this device</div>
      {local.kind === 'commercial-draft' && local.commercial ? (
        <ul className="small" style={{ margin: '6px 0 0', paddingLeft: 18, lineHeight: 1.7 }}>
          <li>
            <strong>{local.commercial.label}</strong> · {local.commercial.lineCount} line
            {local.commercial.lineCount === 1 ? '' : 's'}
          </li>
          <li>Labour {formatCents(local.commercial.labourCents)}</li>
          <li>Total {formatCents(local.commercial.totalCents)}</li>
        </ul>
      ) : local.kind === 'geometry-revision' ? (
        <ul className="small" style={{ margin: '6px 0 0', paddingLeft: 18, lineHeight: 1.7 }}>
          <li>
            <strong>Revision {local.revision ?? '?'}</strong> · {local.planeCount ?? '—'} plane
            {local.planeCount === 1 ? '' : 's'}
          </li>
          <li>Roof area {local.slopeAreaMm2 === null ? 'not recorded' : formatAreaM2(local.slopeAreaMm2)}</li>
          <li>Outline {local.outlinePoints ?? '—'} points · fingerprint {local.fingerprint ?? '—'}</li>
        </ul>
      ) : (
        <p className="small" style={{ margin: '6px 0 0' }}>
          A change to {local.label}. It is held whole, exactly as it was queued.
        </p>
      )}
      <p className="small faint" style={{ margin: '6px 0 0' }}>
        Queued {when(conflict.payload.queuedAt)} · {conflict.attempts} attempt
        {conflict.attempts === 1 ? '' : 's'} to send.
      </p>
    </div>
  );
}

function ServerSide({ conflict }: { conflict: QueuedConflict }) {
  const server = conflict.server;
  if (!server) {
    return (
      <div>
        <div className="eyebrow">The database version</div>
        <p className="small" style={{ margin: '6px 0 0' }}>
          The database could not be read when this conflict was found. Your change is still kept; reload once the
          connection is back to compare the two.
        </p>
      </div>
    );
  }
  const newest = server.revisions[0];
  return (
    <div>
      <div className="eyebrow">The database version</div>
      <ul className="small" style={{ margin: '6px 0 0', paddingLeft: 18, lineHeight: 1.7 }}>
        {newest ? (
          <>
            <li>
              <strong>Revision {newest.revision}</strong> · {newest.state.toLowerCase()} ·{' '}
              {newest.planeCount ?? '—'} plane{newest.planeCount === 1 ? '' : 's'}
            </li>
            <li>
              Roof area {newest.slopeAreaMm2 === null ? 'not recorded' : formatAreaM2(newest.slopeAreaMm2)} · fingerprint{' '}
              {newest.fingerprint || '—'}
            </li>
          </>
        ) : (
          <li>This job has no roof revision in the database.</li>
        )}
        <li>Job status {server.jobStatus ?? 'unknown'} · read {when(server.readAt)}</li>
      </ul>
      {server.revisions.length > 1 && (
        <p className="small faint" style={{ margin: '6px 0 0' }}>
          {server.revisions.length} revisions on record; the newest is shown.
        </p>
      )}
    </div>
  );
}

export function ConflictsPage() {
  const { conflicts, actions, state } = useStore();
  const navigate = useNavigate();
  const [discarding, setDiscarding] = useState<QueuedConflict | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [redriving, setRedriving] = useState<QueuedConflict | null>(null);
  const [redriveDiff, setRedriveDiff] = useState<CommercialDiff | null>(null);
  const [strategy, setStrategy] = useState<RederiveStrategy>('current-prices');
  const [savingRedrive, setSavingRedrive] = useState(false);

  const open = unresolvedConflicts(conflicts);
  const resolved = conflicts.filter((conflict) => conflict.status === 'resolved');
  const jobOf = (conflict: QueuedConflict) => state.jobs.find((job) => job.id === conflict.jobId) ?? null;

  const reapply = (conflict: QueuedConflict) => {
    const outcome = actions.reapplyConflict(conflict.id);
    if (!outcome.ok) {
      setMessage(outcome.message ?? 'The change could not be reapplied.');
      return;
    }
    setMessage('Reapplied as a new draft revision. Accept and approve it on the job as normal.');
    if (conflict.jobId) navigate(`/jobs/${conflict.jobId}?tab=outline`);
  };

  const startRedrive = (conflict: QueuedConflict, next: RederiveStrategy) => {
    const outcome = actions.rederiveConflict(conflict.id, next);
    if (!outcome.ok || !outcome.diff) {
      setMessage(outcome.message ?? 'The draft could not be re-derived.');
      return;
    }
    setRedriving(conflict);
    setRedriveDiff(outcome.diff);
    setStrategy(next);
    setMessage(null);
  };

  const changeStrategy = (next: RederiveStrategy) => {
    setStrategy(next);
    if (redriving) startRedrive(redriving, next);
  };

  const acceptRedrive = () => {
    if (!redriving) return;
    setSavingRedrive(true);
    const outcome = actions.acceptRederive(redriving.id, strategy);
    setSavingRedrive(false);
    if (!outcome.ok) {
      setMessage(outcome.message ?? 'The rebuilt draft could not be saved.');
      return;
    }
    const jobId = redriving.jobId;
    setRedriving(null);
    setRedriveDiff(null);
    setMessage('Re-derived and saved as a new draft revision. Issue it from the job when you are ready.');
    if (jobId) navigate(`/jobs/${jobId}?tab=commercial`);
  };

  const discard = () => {
    if (!discarding) return;
    const outcome = actions.discardConflict(discarding.id);
    setDiscarding(null);
    setMessage(outcome.ok ? 'The local change was discarded. The database version stands.' : outcome.message ?? null);
  };

  return (
    <>
      <PageHead
        eyebrow="Synchronisation"
        title="Conflicts"
        description="Changes this device could not save. Nothing here has been overwritten: each one is held until you decide what to do with it."
      />

      {message && (
        <div className="notice notice-info" role="status" style={{ marginBottom: 16 }}>
          <div>{message}</div>
        </div>
      )}

      {open.length === 0 ? (
        <Card>
          <EmptyState
            title="No unresolved conflicts"
            description="Every change made on this device has reached the database, or is still queued and waiting for a connection."
          />
        </Card>
      ) : (
        open.map((conflict) => {
          const job = jobOf(conflict);
          const isRevision = conflict.local.kind === 'geometry-revision';
          const isCommercial = conflict.local.kind === 'commercial-draft';
          return (
            <Card
              key={conflict.id}
              title={
                job ? (
                  <span style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <Link to={`/jobs/${job.id}`}>
                      {job.jobNumber} · {job.title}
                    </Link>
                    <Badge tone={KIND_TONE[conflict.kind]}>{KIND_LABEL[conflict.kind]}</Badge>
                    {conflict.status === 'reviewing' && <Badge tone="neutral">Under review</Badge>}
                  </span>
                ) : (
                  <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    Workspace change
                    <Badge tone={KIND_TONE[conflict.kind]}>{KIND_LABEL[conflict.kind]}</Badge>
                  </span>
                )
              }
              subtitle={`Refused ${when(conflict.lastAttemptAt)}`}
            >
              <p className="small" style={{ marginTop: 0 }}>
                {KIND_HELP[conflict.kind]}
              </p>
              <div className="notice notice-warn" style={{ marginBottom: 14 }}>
                <IconAlert />
                <div className="small">
                  <strong>The database said:</strong> {conflict.reason}
                </div>
              </div>

              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
                  gap: 16,
                  marginBottom: 16,
                }}
              >
                <LocalSide conflict={conflict} />
                <ServerSide conflict={conflict} />
              </div>

              <div className="toolbar" style={{ flexWrap: 'wrap', gap: 8 }}>
                {isRevision ? (
                  <button type="button" className="btn btn-primary btn-sm" onClick={() => reapply(conflict)}>
                    Reapply as a new revision
                    <IconArrowRight size={14} />
                  </button>
                ) : isCommercial ? (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => startRedrive(conflict, 'current-prices')}
                  >
                    Re-derive from current data
                    <IconArrowRight size={14} />
                  </button>
                ) : (
                  job && (
                    <Link className="btn btn-secondary btn-sm" to={`/jobs/${job.id}`}>
                      Open the job
                    </Link>
                  )
                )}
                {conflict.status !== 'reviewing' && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => {
                      const outcome = actions.reviewConflict(conflict.id, 'Comparing both versions.');
                      setMessage(outcome.ok ? 'Kept for review. Both versions stay on this device.' : outcome.message ?? null);
                    }}
                  >
                    Keep for review
                  </button>
                )}
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setDiscarding(conflict)}>
                  Use the database version
                </button>
              </div>
              {isCommercial && (
                <p className="small faint" style={{ margin: '10px 0 0' }}>
                  Re-deriving prices the preserved line structure against the current roof, specification, labour rate
                  and GST setting. You see every difference before anything is saved, and the result is a draft: it is
                  never issued from this screen.
                </p>
              )}
              {isRevision && (
                <p className="small faint" style={{ margin: '10px 0 0' }}>
                  Reapplying creates a new draft revision from your preserved outline, numbered after the database’s
                  latest revision. The database’s revision is kept. Compare them on the job’s outline tab and accept one
                  before it can be quoted.
                </p>
              )}
            </Card>
          );
        })
      )}

      {resolved.length > 0 && (
        <Card title="Recently resolved" subtitle="Kept as the record of what was decided">
          <table className="table">
            <thead>
              <tr>
                <th>When</th>
                <th>Job</th>
                <th>Change</th>
                <th>Decision</th>
              </tr>
            </thead>
            <tbody>
              {resolved.map((conflict) => {
                const job = jobOf(conflict);
                return (
                  <tr key={conflict.id}>
                    <td className="small">{conflict.resolvedAt ? when(conflict.resolvedAt) : '—'}</td>
                    <td className="small">{job ? `${job.jobNumber} · ${job.title}` : 'Workspace'}</td>
                    <td className="small">
                      {conflict.local.label}
                      {conflict.local.revision !== null ? ` (revision ${conflict.local.revision})` : ''}
                    </td>
                    <td className="small">
                      {conflict.resolution === 'reapplied'
                        ? 'Reapplied as a new revision'
                        : conflict.resolution === 'rederived'
                          ? 'Re-derived as a new draft'
                          : conflict.note === 'Already applied by the database.'
                            ? 'Already in the database'
                            : 'Discarded; database version kept'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Card>
      )}

      <RedriveDialog
        open={redriving !== null}
        diff={redriveDiff}
        busy={savingRedrive}
        strategy={strategy}
        onClose={() => {
          setRedriving(null);
          setRedriveDiff(null);
        }}
        onAccept={acceptRedrive}
        onStrategy={changeStrategy}
      />

      <Modal
        open={discarding !== null}
        title="Use the database version?"
        subtitle="This discards the change kept on this device."
        onClose={() => setDiscarding(null)}
        footer={
          <>
            <button type="button" className="btn btn-ghost" onClick={() => setDiscarding(null)}>
              Cancel
            </button>
            <button type="button" className="btn btn-danger" onClick={discard}>
              Discard my change
            </button>
          </>
        }
      >
        {discarding && (
          <p className="small" style={{ marginTop: 0 }}>
            {discarding.local.kind === 'geometry-revision'
              ? `Your revision ${discarding.local.revision ?? ''} will be removed from this device. The database’s roof stays as it is, and the decision is written to the job’s activity log.`
              : 'The queued change will be removed from this device and the decision is written to the job’s activity log.'}
          </p>
        )}
        <p className="small faint" style={{ marginBottom: 0 }}>
          If you are not sure, keep it for review instead: both versions stay available and nothing is lost.
        </p>
      </Modal>
    </>
  );
}
