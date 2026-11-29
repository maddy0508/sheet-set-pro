import type { CalcSnapshot, Job } from '@/data/types';
import { acceptedRevision, type GeometryRevision } from './geometryRevision';

/**
 * What may be released to manufacturing, and what may not.
 *
 * A layout calculation describes one roof at one moment. The roof can change afterwards — a
 * corner corrected, a plane re-pitched, a new revision accepted — and a calculation made from
 * the old shape keeps looking valid because nothing about it changed. Release therefore never
 * asks "is there a calculation?" but "is the newest calculation for the geometry the job is
 * measured from right now, and did the operator approve that one?".
 *
 * Nothing here re-derives a length or an area: it decides whether an existing snapshot may be
 * used, and explains every reason it may not.
 */

export type Approval = {
  /** The geometry revision the operator reviewed. */
  revisionId: string | null;
  /** The calculation snapshot the operator reviewed. */
  snapshotId: string | null;
  approvedAt: string | null;
} | null;

export type ReleaseInputs = {
  jobId: string;
  /** The revision the job's roof model currently comes from. */
  acceptedRevisionId: string | null;
  acceptedRevisionNumber: number | null;
  approval: Approval;
  /** Every calculation recorded for the job, in any order. */
  snapshots: CalcSnapshot[];
  /** A calculation the operator picked. It must still be the newest for the current geometry. */
  selectedSnapshotId?: string | null;
};

export type ReleaseDecision = {
  ok: boolean;
  blockers: string[];
  /** The calculation manufacturing release would use. Null when none qualifies. */
  snapshot: CalcSnapshot | null;
};

function revisionName(number: number | null): string {
  return number === null ? 'the current geometry' : `roof revision ${number}`;
}

/** Newest first. `createdAt` decides; the array order breaks ties, because newer rows are prepended. */
export function newestSnapshot(snapshots: CalcSnapshot[], jobId: string): CalcSnapshot | null {
  const forJob = snapshots.filter((snapshot) => snapshot.jobId === jobId);
  if (forJob.length === 0) return null;
  return forJob.reduce((newest, candidate) => (candidate.createdAt > newest.createdAt ? candidate : newest));
}

/**
 * The newest calculation made from one roof revision, complete or not.
 *
 * Completeness is deliberately not part of the choice: an older complete calculation must not
 * stand in for a newer one that is blocked, because the blocked one describes the roof as it
 * is now.
 */
export function newestSnapshotForRevision(
  snapshots: CalcSnapshot[],
  jobId: string,
  geometryRevisionId: string | null,
): CalcSnapshot | null {
  if (!geometryRevisionId) return null;
  const matching = snapshots.filter(
    (snapshot) => snapshot.jobId === jobId && snapshot.geometryRevisionId === geometryRevisionId,
  );
  if (matching.length === 0) return null;
  return matching.reduce((newest, candidate) => (candidate.createdAt > newest.createdAt ? candidate : newest));
}

/**
 * The calculation that speaks for the geometry currently on the job: the newest snapshot
 * stamped with that revision, provided it is complete. A snapshot for an older revision, or
 * one with blocking issues, never qualifies.
 */
export function authoritativeSnapshot(
  snapshots: CalcSnapshot[],
  jobId: string,
  geometryRevisionId: string | null,
): CalcSnapshot | null {
  const newest = newestSnapshotForRevision(snapshots, jobId, geometryRevisionId);
  return newest && newest.blockingIssues === 0 ? newest : null;
}

export function checkRelease(inputs: ReleaseInputs): ReleaseDecision {
  const blockers: string[] = [];
  const { jobId, acceptedRevisionId, acceptedRevisionNumber, approval, snapshots } = inputs;

  if (!acceptedRevisionId) {
    return {
      ok: false,
      snapshot: null,
      blockers: [
        'No accepted roof geometry revision. Accept the roof geometry before a layout calculation can be released.',
      ],
    };
  }

  const newestForRevision = newestSnapshotForRevision(snapshots, jobId, acceptedRevisionId);
  const authoritative = newestForRevision && newestForRevision.blockingIssues === 0 ? newestForRevision : null;

  if (!authoritative) {
    if (newestForRevision) {
      blockers.push(
        `The newest calculation for ${revisionName(acceptedRevisionNumber)} is incomplete (${newestForRevision.blockingIssues} blocking issue${
          newestForRevision.blockingIssues === 1 ? '' : 's'
        }). Fix them and recalculate before release.`,
      );
    } else {
      const newest = newestSnapshot(snapshots, jobId);
      if (!newest) {
        blockers.push('No layout calculation exists for this job. Calculate the layout before release.');
      } else if (newest.geometryRevisionId !== acceptedRevisionId) {
        blockers.push(
          `No layout calculation exists for ${revisionName(acceptedRevisionNumber)}. The newest calculation was made from an older roof revision, so it cannot be released. Recalculate.`,
        );
      }
    }
  }

  if (authoritative && inputs.selectedSnapshotId) {
    const selected = snapshots.find((snapshot) => snapshot.id === inputs.selectedSnapshotId);
    if (!selected) {
      blockers.push('The selected calculation is no longer part of this job. Choose the current one.');
    } else if (selected.geometryRevisionId !== acceptedRevisionId) {
      blockers.push(
        `The selected calculation was made from a different roof revision, but the job is measured from ${revisionName(
          acceptedRevisionNumber,
        )}. Recalculate against the current geometry.`,
      );
    } else if (selected.id !== authoritative.id) {
      blockers.push('The selected calculation has been superseded by a newer calculation for the same geometry.');
    }
  }

  if (authoritative) {
    if (!approval || approval.revisionId === null) {
      blockers.push('Operator approval is not tied to a roof revision. Approve the current geometry before release.');
    } else if (approval.revisionId !== acceptedRevisionId) {
      blockers.push(
        `Operator approval refers to a different roof revision, but the job is measured from ${revisionName(
          acceptedRevisionNumber,
        )}. Approve the current geometry again.`,
      );
    } else if (approval.snapshotId !== authoritative.id) {
      blockers.push('A newer calculation has replaced the one that was approved. Review and approve it before release.');
    }
  }

  return { ok: blockers.length === 0, blockers, snapshot: authoritative };
}

/** Everything release needs, read from one consistent view of the workspace. */
export function releaseInputsFor(
  state: { jobs: Job[]; geometryRevisions: GeometryRevision[]; snapshots: CalcSnapshot[] },
  jobId: string,
): ReleaseInputs {
  const job = state.jobs.find((candidate) => candidate.id === jobId);
  const accepted = acceptedRevision(state.geometryRevisions, jobId);
  return {
    jobId,
    acceptedRevisionId: accepted?.id ?? null,
    acceptedRevisionNumber: accepted?.revision ?? null,
    approval:
      job && job.operatorApproved
        ? {
            revisionId: job.operatorApprovedRevisionId,
            snapshotId: job.operatorApprovedSnapshotId,
            approvedAt: job.operatorApprovedAt,
          }
        : null,
    snapshots: state.snapshots,
  };
}

/**
 * Record an approval against the geometry and the calculation that exist right now.
 * Whatever the caller believes it is approving is ignored: the ids come from the state.
 */
export function bindApproval(
  job: Job,
  state: { geometryRevisions: GeometryRevision[]; snapshots: CalcSnapshot[] },
  at: string,
): Job {
  const accepted = acceptedRevision(state.geometryRevisions, job.id);
  const snapshot = accepted ? authoritativeSnapshot(state.snapshots, job.id, accepted.id) : null;
  return {
    ...job,
    operatorApproved: true,
    operatorApprovedRevisionId: accepted?.id ?? null,
    operatorApprovedSnapshotId: snapshot?.id ?? null,
    operatorApprovedAt: at,
  };
}

/** Withdraw an approval, leaving no revision or calculation attached to it. */
export function clearApproval(job: Job, at: string): Job {
  if (!job.operatorApproved && !job.operatorApprovedRevisionId) return job;
  return {
    ...job,
    operatorApproved: false,
    operatorApprovedRevisionId: null,
    operatorApprovedSnapshotId: null,
    operatorApprovedAt: null,
    updatedAt: at,
  };
}
