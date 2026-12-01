import { lazy, Suspense, useMemo, useRef } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useStore } from '@/data/store';
import { conflictsForJob } from '@/data/conflicts';
import { describeActivityType, jobTimeline } from '@/domain/activity';
import { computeJob } from '@/lib/jobCalc';
import { jobCosting } from '@/lib/costing';
import { formatAreaM2, formatCents, formatMm } from '@/domain/units';
import { Badge, Card, Field, JobStatusBadge, Notice, SelectInput, SourceBadge, Stat, Tabs, TextArea } from '@/ui';
import { IconAlert, IconArrowLeft, IconCheck } from '@/ui/icons';
import type { JobStatus } from '@/data/types';
import { MeasureTab } from './job/MeasureTab';
import { OutlineTab } from './job/OutlineTab';
import { RoofTab } from './job/RoofTab';
import { AerialTab } from './job/AerialTab';
import { LayoutTab } from './job/LayoutTab';
import { MaterialsTab } from './job/MaterialsTab';
import { CommercialTab } from './job/CommercialTab';
import { BillingTab } from './job/BillingTab';
import { JobDetailsCard } from './job/JobDetailsCard';

const ModelTab = lazy(() => import('./job/ModelTab').then((module) => ({ default: module.ModelTab })));

type TabId =
  | 'overview'
  | 'measure'
  | 'outline'
  | 'roof'
  | 'aerial'
  | 'model'
  | 'layout'
  | 'materials'
  | 'commercial'
  | 'billing'
  | 'activity';

const TAB_IDS: TabId[] = [
  'overview',
  'measure',
  'outline',
  'roof',
  'aerial',
  'model',
  'layout',
  'materials',
  'commercial',
  'billing',
  'activity',
];

export function JobWorkspace() {
  const { jobId = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const { state, actions, conflicts } = useStore();

  const job = state.jobs.find((j) => j.id === jobId) ?? null;
  const planes = useMemo(() => state.planes.filter((p) => p.jobId === jobId), [state.planes, jobId]);
  const flashings = useMemo(() => state.flashings.filter((f) => f.jobId === jobId), [state.flashings, jobId]);
  const evidence = useMemo(() => state.evidence.filter((e) => e.jobId === jobId), [state.evidence, jobId]);
  const measurements = useMemo(() => state.measurements.filter((m) => m.jobId === jobId), [state.measurements, jobId]);
  const profile = state.catalogue.find((p) => p.id === job?.profileId) ?? null;

  // An approval names a revision and a calculation, so the screen has to know which ones are
  // current before it can offer the approval.
  const acceptedRevision = useMemo(() => {
    const accepted = state.geometryRevisions.filter(
      (revision) => revision.jobId === jobId && revision.state === 'ACCEPTED',
    );
    if (accepted.length === 0) return null;
    return accepted.reduce((newest, revision) => (revision.revision > newest.revision ? revision : newest));
  }, [state.geometryRevisions, jobId]);
  const acceptedSnapshot = useMemo(() => {
    if (!acceptedRevision) return null;
    const matching = state.snapshots.filter(
      (snapshot) => snapshot.jobId === jobId && snapshot.geometryRevisionId === acceptedRevision.id,
    );
    if (matching.length === 0) return null;
    return matching.reduce((newest, snapshot) =>
      Date.parse(snapshot.createdAt) > Date.parse(newest.createdAt) ? snapshot : newest,
    );
  }, [state.snapshots, jobId, acceptedRevision]);
  const approvalGap = !acceptedRevision
    ? 'Accept a roof geometry revision on the Roof tab before approving: the approval has to name the revision the roof would be built from.'
    : !acceptedSnapshot
      ? `Record a calculation for revision ${acceptedRevision.revision} on the Layout tab before approving: the approval has to name the numbers the roof would be cut from.`
      : null;

  const computation = useMemo(
    () => (job ? computeJob({ job, planes, flashings, measurements, profile }) : null),
    [job, planes, flashings, measurements, profile],
  );

  const rawTab = params.get('tab') as TabId | null;
  const activeTab: TabId = rawTab && TAB_IDS.includes(rawTab) ? rawTab : 'overview';

  if (!job || !computation) {
    return (
      <div className="empty">
        <strong>Job not found</strong>
        <p>It may have been removed from this workspace.</p>
        <Link to="/jobs" className="btn btn-secondary btn-sm">
          Back to jobs
        </Link>
      </div>
    );
  }

  const customer = state.customers.find((c) => c.id === job.customerId);
  const quotes = state.quotes.filter((q) => q.jobId === job.id);
  const invoices = state.invoices.filter((i) => i.jobId === job.id);
  const estimates = state.estimates.filter((e) => e.jobId === job.id);
  const payments = state.payments.filter((p) => p.jobId === job.id);
  const jobActivity = jobTimeline(state.activity, job.id);

  const costing = jobCosting({
    areaMm2: computation.areaMm2,
    bomLines: computation.bom.lines,
    invoices,
    allocations: state.allocations,
    company: state.company,
  });

  // The tabs see the planes the calculation ran on, so the plan, the 3D model and the
  // numbers can never disagree about the overhang.
  const tabProps = {
    job,
    planes: computation.planes,
    flashings,
    evidence,
    measurements,
    profile,
    computation,
    costing,
  };

  const nextStep = (() => {
    if (planes.length === 0)
      return {
        label: 'Capture the roof',
        tab: 'outline' as TabId,
        detail: 'Trace the outline, divide it into planes and accept the geometry.',
      };
    if (computation.blockingCount > 0) return { label: 'Resolve validation', tab: 'roof' as TabId, detail: `${computation.blockingCount} blocking check${computation.blockingCount === 1 ? '' : 's'} must be cleared.` };
    if (!computation.layout.ok) return { label: 'Complete the product rules', tab: 'layout' as TabId, detail: computation.layout.reason };
    if (estimates.length === 0) return { label: 'Build an estimate', tab: 'commercial' as TabId, detail: 'Turn the bill of materials into a priced revision.' };
    if (quotes.length === 0) return { label: 'Issue a quote', tab: 'commercial' as TabId, detail: 'Send the priced revision to the customer.' };
    if (invoices.length === 0) return { label: 'Raise an invoice', tab: 'billing' as TabId, detail: 'Invoice the accepted quote.' };
    return { label: 'Review the commercial position', tab: 'billing' as TabId, detail: 'Check outstanding balances and allocations.' };
  })();

  const tabsRef = useRef<HTMLDivElement>(null);

  const setTab = (tab: TabId) => {
    const next = new URLSearchParams(params);
    next.set('tab', tab);
    setParams(next, { replace: true });
    // On a phone the summary cards push the tab strip below the fold, so choosing a tab changed
    // nothing visible. Bring the strip and the panel it controls to the top of the screen.
    if (window.matchMedia('(max-width: 720px)').matches) {
      requestAnimationFrame(() => tabsRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' }));
    }
  };

  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 }}>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => navigate('/jobs')}>
          <IconArrowLeft size={13} />
          Jobs
        </button>
        <span className="faint small">/</span>
        <span className="small faint">{job.jobNumber}</span>
      </div>

      <div className="page-head" style={{ marginBottom: 16 }}>
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <h1>{job.title}</h1>
            <JobStatusBadge status={job.status} />
            {job.sourceType !== 'REAL' && <SourceBadge source={job.sourceType} />}
          </div>
          <p>
            {customer?.name ?? 'Customer removed'}
            {job.siteAddress ? ` · ${job.siteAddress}` : ''}
            {profile ? ` · ${profile.name}` : ' · No product selected'}
          </p>
        </div>
        <div className="toolbar">
          <SelectInput
            value={job.status}
            onChange={(e) => actions.updateJob(job.id, { status: e.target.value as JobStatus })}
            aria-label="Job status"
            style={{ maxWidth: 170 }}
          >
            {(['draft', 'measured', 'geometry_validated', 'calculated', 'quoted', 'won', 'invoiced', 'paid', 'lost'] as JobStatus[]).map((status) => (
              <option key={status} value={status}>
                {status.replace(/_/g, ' ')}
              </option>
            ))}
          </SelectInput>
        </div>
      </div>

      <div className="grid grid-4" style={{ marginBottom: 16 }}>
        <Stat label="Roof area" value={computation.areaMm2 > 0 ? formatAreaM2(computation.areaMm2) : '—'} hint={`${planes.length} plane${planes.length === 1 ? '' : 's'}`} />
        <Stat
          label="Sheets"
          value={computation.layout.ok ? computation.layout.totalSheets : '—'}
          hint={computation.layout.ok ? `${formatMm(computation.layout.totalSheetLengthMm)} total cut` : 'Rules incomplete'}
        />
        <Stat
          label="Materials"
          value={
            computation.bom.lines.reduce((sum, line) => sum + Math.round((line.quantityMicro * line.unitPriceCents) / 1_000_000), 0) > 0
              ? formatCents(computation.bom.lines.reduce((sum, line) => sum + Math.round((line.quantityMicro * line.unitPriceCents) / 1_000_000), 0))
              : '—'
          }
          hint={computation.bom.incomplete ? 'Incomplete specification' : 'Costed from current rules'}
        />
        <Stat
          accent
          label="Order grade"
          value={computation.orderBlockers.length === 0 ? 'Ready' : 'Blocked'}
          hint={computation.orderBlockers.length === 0 ? 'All conditions satisfied' : `${computation.orderBlockers.length} condition${computation.orderBlockers.length === 1 ? '' : 's'} outstanding`}
        />
      </div>

      <div ref={tabsRef} className="tabs-anchor">
      <Card tight>
        <Tabs
          active={activeTab}
          onChange={setTab}
          items={[
            { id: 'overview', label: 'Overview' },
            { id: 'measure', label: 'Measure', count: measurements.filter((m) => m.isActive).length },
            {
              id: 'outline',
              label: 'Roof outline',
              count: state.geometryRevisions.filter((revision) => revision.jobId === job.id && revision.state !== 'SUPERSEDED')
                .length,
            },
            { id: 'roof', label: 'Roof', count: planes.length },
            { id: 'aerial', label: 'Aerial & AI' },
            { id: 'model', label: '3D model', count: planes.length },
            { id: 'layout', label: 'Sheet layout' },
            { id: 'materials', label: 'Materials', count: computation.bom.lines.length },
            { id: 'commercial', label: 'Estimate & quote', count: quotes.length },
            { id: 'billing', label: 'Invoice & payments', count: invoices.length },
            { id: 'activity', label: 'Activity' },
          ]}
        />
        <div style={{ padding: 18 }}>
          {conflictsForJob(conflicts, job.id).length > 0 && (
            <Notice tone="warn" icon={<IconAlert />}>
              <div>
                <strong>
                  {conflictsForJob(conflicts, job.id).length} change
                  {conflictsForJob(conflicts, job.id).length === 1 ? '' : 's'} for this job could not be saved
                </strong>
                <div className="small" style={{ marginTop: 4 }}>
                  Your work is kept on this device, not overwritten.{' '}
                  <Link to="/conflicts">Review the conflict</Link> to compare it with the database version and decide
                  what to keep.
                </div>
              </div>
            </Notice>
          )}
          {activeTab === 'overview' && (
            <div className="grid grid-sidebar">
              <div className="grid" style={{ gap: 16 }}>
                <Card title="Next step" subtitle="Where this job needs attention now">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
                    <div style={{ flex: 1, minWidth: 200 }}>
                      <div className="cell-strong" style={{ fontSize: 15 }}>{nextStep.label}</div>
                      <div className="small muted" style={{ marginTop: 2 }}>{nextStep.detail}</div>
                    </div>
                    <button type="button" className="btn btn-primary btn-sm" onClick={() => setTab(nextStep.tab)}>
                      Open
                    </button>
                  </div>
                </Card>

                <Card title="Validation" subtitle="Geometry and specification checks">
                  {computation.issues.length === 0 ? (
                    <div className="notice notice-ok">
                      <IconCheck />
                      <div>All geometry and specification checks pass.</div>
                    </div>
                  ) : (
                    <div className="grid" style={{ gap: 8 }}>
                      {computation.issues.slice(0, 8).map((issue, index) => (
                        <div key={`${issue.ruleId}-${index}`} className={issue.severity === 'blocking' ? 'notice notice-danger' : 'notice notice-warn'}>
                          <IconAlert />
                          <div>
                            <strong>{issue.ruleId}</strong> · {issue.message}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </Card>

                <Card title="Order-grade conditions" subtitle="Every condition must hold before manufacturing output is possible">
                  {computation.orderBlockers.length === 0 ? (
                    <div className="notice notice-ok">
                      <IconCheck />
                      <div>All order-grade conditions are satisfied for this revision.</div>
                    </div>
                  ) : (
                    <div className="grid" style={{ gap: 6 }}>
                      {computation.orderBlockers.map((blocker) => (
                        <div key={blocker} className="small" style={{ display: 'flex', gap: 8, alignItems: 'center', color: 'var(--warn-500)' }}>
                          <span style={{ width: 6, height: 6, borderRadius: 999, background: 'currentColor' }} />
                          {blocker}
                        </div>
                      ))}
                    </div>
                  )}
                </Card>
              </div>

              <div className="grid" style={{ gap: 16 }}>
                <JobDetailsCard job={job} customer={customer} profile={profile} evidenceCount={evidence.length} />

                <Card title="Operator approval" subtitle="Required before any order-grade release">
                  {computation.approval.state === 'CURRENT' ? (
                    <Notice tone="ok" icon={<IconCheck />}>
                      Approved {new Date(computation.approval.approvedAt).toLocaleString('en-AU')} for roof revision{' '}
                      {acceptedRevision ? <strong>{acceptedRevision.revision}</strong> : null} and its calculation{' '}
                      <span className="mono">{(job.operatorApprovedSnapshotId ?? '').slice(0, 8)}</span> (
                      <span className="mono">{computation.approval.fingerprint.slice(0, 12)}</span>). A different
                      revision or a recalculation makes this approval stale.
                    </Notice>
                  ) : (
                    <Notice tone={computation.approval.state === 'STALE' ? 'warn' : 'info'} icon={<IconAlert />}>
                      {computation.approval.reason}
                    </Notice>
                  )}
                  {approvalGap && (
                    <Notice tone="info" icon={<IconAlert />}>
                      {approvalGap}
                    </Notice>
                  )}
                  <div className="row" style={{ gap: 8, marginTop: 12 }}>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => actions.approveGeometry(job.id)}
                      disabled={planes.length === 0 || approvalGap !== null}
                    >
                      {computation.approval.state === 'CURRENT' ? 'Re-approve this revision' : 'Approve this roof revision'}
                    </button>
                    {job.operatorApproved && (
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => actions.withdrawApproval(job.id)}>
                        Withdraw approval
                      </button>
                    )}
                  </div>
                  {planes.length === 0 && (
                    <p className="small faint" style={{ marginBottom: 0 }}>
                      Capture at least one roof plane before approval can be recorded.
                    </p>
                  )}
                  <hr className="divider" />
                  <Field label="Job notes">
                    <TextArea
                      value={job.notes}
                      onChange={(e) => actions.updateJob(job.id, { notes: e.target.value })}
                      placeholder="Site access, colour selection, customer requests…"
                    />
                  </Field>
                </Card>

                <Card title="Commercial position">
                  <dl className="kv">
                    <dt>Estimates</dt>
                    <dd>{estimates.length}</dd>
                    <dt>Quotes</dt>
                    <dd>
                      {quotes.length > 0 ? formatCents(quotes[0].totals.totalCents) : <span className="faint">None issued</span>}
                    </dd>
                    <dt>Invoiced</dt>
                    <dd>
                      {invoices.length > 0
                        ? formatCents(invoices.filter((i) => i.status === 'issued').reduce((s, i) => s + i.totals.totalCents, 0))
                        : <span className="faint">None</span>}
                    </dd>
                    <dt>Payments</dt>
                    <dd>{payments.length}</dd>
                  </dl>
                </Card>

                <Card title="Job costing" subtitle="Estimated cost against invoiced revenue, excluding GST">
                  <dl className="kv">
                    <dt>Material cost (est.)</dt>
                    <dd>{formatCents(costing.materialCostCents)}</dd>
                    <dt>Labour cost (est.)</dt>
                    <dd>{costing.labourCostCents === null ? <span className="faint">Rate not set</span> : formatCents(costing.labourCostCents)}</dd>
                    <dt>Invoiced revenue</dt>
                    <dd>{formatCents(costing.revenueCents)}</dd>
                    <dt>Received</dt>
                    <dd>{formatCents(costing.receivedCents)}</dd>
                    <dt>Outstanding</dt>
                    <dd>{formatCents(costing.outstandingCents)}</dd>
                    <dt>Gross profit</dt>
                    <dd>
                      {costing.profitCents === null ? (
                        <span className="faint">Unknown</span>
                      ) : (
                        <span style={{ fontWeight: 700 }}>
                          {formatCents(costing.profitCents)}
                          {costing.marginBp !== null && <span className="faint small"> · {(costing.marginBp / 100).toFixed(1)}%</span>}
                        </span>
                      )}
                    </dd>
                  </dl>
                  {costing.caveats.length > 0 && (
                    <div className="small faint" style={{ marginTop: 10, lineHeight: 1.5 }}>
                      {costing.caveats.map((caveat) => (
                        <div key={caveat}>· {caveat}</div>
                      ))}
                    </div>
                  )}
                </Card>
              </div>
            </div>
          )}

          {activeTab === 'measure' && <MeasureTab {...tabProps} />}
          {activeTab === 'outline' && <OutlineTab {...tabProps} />}
          {activeTab === 'roof' && <RoofTab {...tabProps} />}
          {activeTab === 'aerial' && <AerialTab job={job} />}
          {activeTab === 'model' && (
            <Suspense fallback={<div className="empty">Loading the 3D model…</div>}>
              <ModelTab {...tabProps} />
            </Suspense>
          )}
          {activeTab === 'layout' && <LayoutTab {...tabProps} />}
          {activeTab === 'materials' && <MaterialsTab {...tabProps} />}
          {activeTab === 'commercial' && <CommercialTab {...tabProps} />}
          {activeTab === 'billing' && <BillingTab {...tabProps} />}

          {activeTab === 'activity' && (
            <Card title="Activity" subtitle="Append-only record of what happened to this job">
              {jobActivity.length === 0 ? (
                <div className="small muted" data-testid="activity-empty">
                  Nothing has been recorded against this job yet. Creating the job, capturing a roof, recording a
                  measurement, issuing a quote or taking a payment each add an entry here.
                </div>
              ) : (
                <ul className="timeline" data-testid="activity-timeline">
                  {jobActivity.map((event) => (
                    <li key={event.id} data-testid="activity-event">
                      <div className="when">
                        {new Date(event.at).toLocaleString('en-AU', {
                          day: '2-digit',
                          month: 'short',
                          year: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </div>
                      <div className="what">
                        <strong>{describeActivityType(event.type)}</strong>
                        <div>{event.detail}</div>
                      </div>
                      <div className="small faint mono">{event.type}</div>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          )}
        </div>
      </Card>
      </div>

      {job.sourceType !== 'REAL' && (
        <div style={{ marginTop: 14 }}>
          <Notice tone="warn" icon={<IconAlert />}>
            This job is labelled <Badge tone="warn">{job.sourceType}</Badge>. It demonstrates the workflow and is excluded
            from operational validation, which requires real reference jobs reviewed by the owner.
          </Notice>
        </div>
      )}
    </>
  );
}
