import type { CalcSnapshot, Job, Plane } from '@/data/types';
import { geometryApprovalFingerprint } from './approval';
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
 * `CalcSnapshot.isAuthoritative` is not consulted: it records where a calculation ran (the
 * layout tab labels it "Server" or "Draft"), not whether the result may be released.
 *
 * Nothing here re-derives a length or an area: it decides whether an existing snapshot may be
 * used, and explains every reason it may not.
 */

export type Approval = {
  /** Fingerprint of the geometry the operator had on screen. */
  fingerprint: string | null;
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
  /** Fingerprint of the planes the job holds right now. */
  currentFingerprint: string;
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

function newestOf(candidates: CalcSnapshot[]): CalcSnapshot | null {
  if (candidates.length === 0) return null;
  return candidates.reduce((newest, candidate) => (candidate.createdAt > newest.createdAt ? candidate : newest));
}

/** Newest first. `createdAt` decides; the array order breaks ties, because newer rows are prepended. */
export function newestSnapshot(snapshots: CalcSnapshot[], jobId: string): CalcSnapshot | null {
  return newestOf(snapshots.filter((snapshot) => snapshot.jobId === jobId));
}

/**
 * The newest calculation made from one geometry revision, complete or not. Whether it is
 * usable is a separate question: a newer incomplete calculation must never lose to an older
 * complete one, so selection happens before eligibility is judged.
 */
export function newestSnapshotForRevision(
  snapshots: CalcSnapshot[],
  jobId: string,
  geometryRevisionId: string | null,
): CalcSnapshot | null {
  if (!geometryRevisionId) return null;
  return newestOf(
    snapshots.filter(
      (snapshot) => snapshot.jobId === jobId && snapshot.geometryRevisionId === geometryRevisionId,
    ),
  );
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
  const { jobId, acceptedRevisionId, acceptedRevisionNumber, approval, snapshots, currentFingerprint } = inputs;

  if (!acceptedRevisionId) {
    return {
      ok: false,
      snapshot: null,
      blockers: [
        'No accepted roof geometry revision. Accept the roof geometry before a layout calculation can be released.',
      ],
    };
  }

  const newest = newestSnapshotForRevision(snapshots, jobId, acceptedRevisionId);
  const eligible = newest && newest.blockingIssues === 0 ? newest : null;

  if (!newest) {
    const anyForJob = newestSnapshot(snapshots, jobId);
    if (!anyForJob) {
      blockers.push('No layout calculation exists for this job. Calculate the layout before release.');
    } else {
      blockers.push(
        `No layout calculation exists for ${revisionName(acceptedRevisionNumber)}. The newest calculation was made from a different roof revision, so it cannot be released. Recalculate.`,
      );
    }
  } else if (!eligible) {
    blockers.push(
      `The newest calculation for ${revisionName(acceptedRevisionNumber)} is incomplete (${newest.blockingIssues} blocking issue${
        newest.blockingIssues === 1 ? '' : 's'
      }). An older calculation does not stand in for it: fix the issues and recalculate.`,
    );
  }

  if (eligible && inputs.selectedSnapshotId) {
    const selected = snapshots.find((snapshot) => snapshot.id === inputs.selectedSnapshotId);
    if (!selected) {
      blockers.push('The selected calculation is no longer part of this job. Choose the current one.');
    } else if (selected.geometryRevisionId !== acceptedRevisionId) {
      blockers.push(
        `The selected calculation was made from a different roof revision, but the job is measured from ${revisionName(
          acceptedRevisionNumber,
        )}. Recalculate against the current geometry.`,
      );
    } else if (selected.id !== eligible.id) {
      blockers.push('The selected calculation has been superseded by a newer calculation for the same geometry.');
    }
  }

  if (eligible) {
    if (!approval) {
      blockers.push('The operator has not approved this roof. Approve the current geometry before release.');
    } else if (!approval.fingerprint || approval.fingerprint !== currentFingerprint) {
      blockers.push(
        'The roof geometry has changed since it was approved. Review the current geometry and approve it again.',
      );
    } else if (approval.revisionId === null) {
      blockers.push('Operator approval is not tied to a roof revision. Approve the current geometry before release.');
    } else if (approval.revisionId !== acceptedRevisionId) {
      blockers.push(
        `Operator approval refers to a different roof revision, but the job is measured from ${revisionName(
          acceptedRevisionNumber,
        )}. Approve the current geometry again.`,
      );
    } else if (approval.snapshotId !== eligible.id) {
      blockers.push('A newer calculation has replaced the one that was approved. Review and approve it before release.');
    }
  }

  return { ok: blockers.length === 0, blockers, snapshot: eligible };
}

type ReleaseState = {
  jobs: Job[];
  planes: Plane[];
  geometryRevisions: GeometryRevision[];
  snapshots: CalcSnapshot[];
};

/** Everything release needs, read from one consistent view of the workspace. */
export function releaseInputsFor(state: ReleaseState, jobId: string): ReleaseInputs {
  const job = state.jobs.find((candidate) => candidate.id === jobId);
  const accepted = acceptedRevision(state.geometryRevisions, jobId);
  return {
    jobId,
    acceptedRevisionId: accepted?.id ?? null,
    acceptedRevisionNumber: accepted?.revision ?? null,
    currentFingerprint: geometryApprovalFingerprint(state.planes.filter((plane) => plane.jobId === jobId)),
    approval:
      job && job.operatorApproved
        ? {
            fingerprint: job.operatorApprovedFingerprint,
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
 * Whatever the caller believes it is approving is ignored: every id and the fingerprint come
 * from the state being written.
 */
export function bindApproval(
  job: Job,
  state: { planes: Plane[]; geometryRevisions: GeometryRevision[]; snapshots: CalcSnapshot[] },
  at: string,
): Job {
  const planes = state.planes.filter((plane) => plane.jobId === job.id);
  const accepted = acceptedRevision(state.geometryRevisions, job.id);
  const snapshot = accepted ? authoritativeSnapshot(state.snapshots, job.id, accepted.id) : null;
  return {
    ...job,
    operatorApproved: true,
    operatorApprovedFingerprint: geometryApprovalFingerprint(planes),
    operatorApprovedRevisionId: accepted?.id ?? null,
    operatorApprovedSnapshotId: snapshot?.id ?? null,
    operatorApprovedAt: at,
  };
}

/** Withdraw an approval, leaving no geometry, revision or calculation attached to it. */
export function clearApproval(job: Job, at: string): Job {
  if (!job.operatorApproved && !job.operatorApprovedRevisionId && !job.operatorApprovedFingerprint) return job;
  return {
    ...job,
    operatorApproved: false,
    operatorApprovedFingerprint: null,
    operatorApprovedRevisionId: null,
    operatorApprovedSnapshotId: null,
    operatorApprovedAt: null,
    updatedAt: at,
  };
}
