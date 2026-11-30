import { useState } from 'react';
import { useStore } from '@/data/store';
import type { CatalogueProfile, Customer, Job } from '@/data/types';
import {
  COLOUR_MAX_LENGTH,
  colourIssue,
  formatJobDate,
  normaliseColour,
  normaliseRequiredBy,
  requiredByIssue,
  requiredByState,
  todayIso,
} from '@/domain/jobDetails';
import { Badge, Card, Field, TextInput } from '@/ui';

/**
 * The job's stated facts, and the two of them the operator sets here: the roof colour and the date
 * the material is wanted. Both stay blank until someone says otherwise — a colour is never
 * guessed, because ordering the wrong one is an expensive way to learn that.
 */

type Props = {
  job: Job;
  customer: Customer | undefined;
  profile: CatalogueProfile | null | undefined;
  evidenceCount: number;
};

export function JobDetailsCard({ job, customer, profile, evidenceCount }: Props) {
  const { actions } = useStore();
  const [editing, setEditing] = useState(false);
  const [colour, setColour] = useState(job.colour ?? '');
  const [requiredBy, setRequiredBy] = useState(job.requiredBy ?? '');
  const [error, setError] = useState<string | null>(null);

  const dueState = requiredByState(job.requiredBy, todayIso());

  function startEditing() {
    setColour(job.colour ?? '');
    setRequiredBy(job.requiredBy ?? '');
    setError(null);
    setEditing(true);
  }

  function save() {
    const colourProblem = colourIssue(colour);
    if (colourProblem) return setError(colourProblem);
    const dateProblem = requiredByIssue(requiredBy);
    if (dateProblem) return setError(dateProblem);
    actions.saveJob({
      id: job.id,
      customerId: job.customerId,
      title: job.title,
      colour: normaliseColour(colour),
      requiredBy: normaliseRequiredBy(requiredBy),
    });
    setEditing(false);
    setError(null);
  }

  return (
    <Card
      title="Job details"
      action={
        editing ? null : (
          <button type="button" className="btn btn-secondary btn-sm" onClick={startEditing} data-testid="job-details-edit">
            Edit
          </button>
        )
      }
    >
      <dl className="kv">
        <dt>Customer</dt>
        <dd>{customer?.name ?? '—'}</dd>
        <dt>Job number</dt>
        <dd className="mono">{job.jobNumber}</dd>
        <dt>Site</dt>
        <dd>{job.siteAddress || <span className="faint">Not recorded</span>}</dd>
        <dt>Coordinate system</dt>
        <dd>{job.crsEpsg ? `EPSG:${job.crsEpsg}` : <span className="faint">Not set</span>}</dd>
        <dt>Product</dt>
        <dd>
          {profile?.name ?? <span className="faint">None</span>}
          {profile && profile.verificationState !== 'VERIFIED' && (
            <div style={{ marginTop: 4 }}>
              <Badge tone="warn">Not verified</Badge>
            </div>
          )}
        </dd>
        <dt>Roof colour</dt>
        <dd data-testid="job-colour">
          {job.colour ?? <span className="faint">Not chosen yet</span>}
        </dd>
        <dt>Required by</dt>
        <dd data-testid="job-required-by">
          {job.requiredBy ? (
            <span style={{ display: 'inline-flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <span style={{ whiteSpace: 'nowrap' }}>{formatJobDate(job.requiredBy)}</span>
              {dueState === 'overdue' && <Badge tone="danger">Overdue</Badge>}
              {dueState === 'due-soon' && <Badge tone="warn">Due this week</Badge>}
            </span>
          ) : (
            <span className="faint">Not recorded</span>
          )}
        </dd>
        <dt>Evidence</dt>
        <dd>
          {evidenceCount} record{evidenceCount === 1 ? '' : 's'}
        </dd>
      </dl>

      {editing && (
        <div className="grid" style={{ gap: 12, marginTop: 14 }} data-testid="job-details-form">
          <Field label="Roof colour" hint="As the customer chose it.">
            <TextInput
              value={colour}
              maxLength={COLOUR_MAX_LENGTH}
              placeholder="e.g. Monument"
              onChange={(event) => setColour(event.target.value)}
            />
          </Field>
          <Field label="Required by" hint="Date the material is wanted on site." error={error ?? undefined}>
            <TextInput type="date" value={requiredBy} onChange={(event) => setRequiredBy(event.target.value)} />
          </Field>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="btn btn-primary btn-sm" onClick={save} data-testid="job-details-save">
              Save
            </button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setEditing(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </Card>
  );
}
