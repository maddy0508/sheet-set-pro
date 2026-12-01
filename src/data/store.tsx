import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type {
  ActivityEvent,
  Allocation,
  AppState,
  CalcSnapshot,
  CatalogueProfile,
  Company,
  Customer,
  DocLine,
  Estimate,
  Evidence,
  Invoice,
  Job,
  Measurement,
  Payment,
  Plane,
  Quote,
} from './types';
import { createInitialState } from './seed';
import { isSupabaseConfigured } from '@/lib/supabase';
import { buildSavePayload, loadWorkspace, readJobServerState, sendSavePayload } from './remote';
import { TABLE_PLANS } from './persistence';
import {
  browserStore,
  describeFailure,
  drainOutbox,
  enqueue,
  isNetworkFailure,
  isOnline,
  normaliseState,
  readCache,
  readOutbox,
  writeCache,
  type ConflictDecision,
  type QueuedSave,
} from './offline';
import {
  attachServerState,
  localProposalOf,
  markReviewing,
  readConflicts,
  recordConflict,
  resolveConflict,
  unresolvedConflicts,
  type QueuedConflict,
} from './conflicts';
import { withServerEvidence, type SaveFailure } from './saveFailure';
import {
  CatalogueError,
  applyCatalogueEdit,
  archiveProfile,
  catalogueReferences,
  deriveVerificationState,
  isOrderGrade,
  revokeVerification,
  specificationOf,
  stampCatalogueRevision,
  verifyProfile,
} from '@/domain/catalogue';
import { computeTotals, applyMargin } from '@/domain/pricing';
import {
  commercialDraftsIn,
  diffProposals,
  proposalFromEstimate,
  proposalFromQuote,
  rebuildBlockers,
  rederiveProposal,
  totalsFor,
  type CommercialDiff,
  type CommercialProposal,
  type CurrentPricing,
  type RederiveStrategy,
} from '@/domain/commercialRecovery';
import { computeJob } from '@/lib/jobCalc';
import {
  checkAllocation,
  checkInvoiceVoid,
  checkPaymentAmount,
  checkPaymentFitsInvoices,
  decideGst,
} from '@/domain/commercial';
import { fingerprint, formatAreaM2, MM_PER_M } from '@/domain/units';
import {
  GeometryRevisionError,
  acceptRevision,
  buildRevision,
  nextRevisionNumber,
  stampGeometryRevision,
  type AiProposal,
  type GeometryProvenance,
  type GeometryRevision,
} from '@/domain/geometryRevision';
import type { ImageryRecord } from '@/domain/imagery';
import type { AffineTransform } from '@/domain/geo';
import type { AnalysisResult } from '@/data/aiService';
import type { OutlinePoint } from '@/domain/outline';
import type { PlaneDraft } from '@/domain/roofPlanes';
import {
  currentInvoiceQuote,
  geometryApprovalFingerprint,
  invoiceReleaseBlocker,
  invoiceSupersedeBlocker,
  quoteGeometryState,
  quoteReleaseBlocker,
  releaseBlocker,
  type ApprovalBinding,
} from '@/domain/approval';
import { planRunMm } from '@/domain/roof3d';
import { captureInvoiceSnapshot, captureQuoteSnapshot } from '@/lib/document';
import type { EvidenceKind, FlashingKind, MeasurementGrade, SourceType } from '@/domain/types';
import type { Flashing } from './types';
import { normaliseTimestamp } from '@/lib/time';
import { DEFAULT_GUTTER_OVERHANG_MM } from '@/domain/overhang';
import { normaliseColour, normaliseRequiredBy } from '@/domain/jobDetails';
import type { WorkspaceBackup } from '@/lib/backup';
import { createRestoreRunner } from '@/lib/restore';
import { createOptimisticCommit, createWriteQueue } from './writeQueue';

const STORAGE_KEY = 'sheet-set-pro.state.v1';

const uid = () =>
  typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `id-${Date.now()}-${Math.random().toString(16).slice(2)}`;
const nowIso = () => new Date().toISOString();

/**
 * An AI analysis on its way from the aerial tab to the outline editor.
 *
 * It is held in memory only: the analysis describes an image, not the workspace, and it stops
 * being meaningful the moment the operator leaves the job. Geometry is what gets saved, once
 * the operator has made it.
 */
export type StagedAerialOutline = {
  jobId: string;
  /** Null when the operator traced the outline by hand instead of taking a detector proposal. */
  analysis: AnalysisResult | null;
  candidateId: string | null;
  transform: AffineTransform;
  imageRef: string | null;
  /** Where the imagery came from and what its licence allows. Carried into the geometry provenance. */
  imagery: ImageryRecord | null;
  /** An outline traced on a captured raster, already in plan millimetres. */
  manualOutlineMm?: OutlinePoint[] | null;
  /** Where the imagery came from, when it was a map capture rather than an uploaded file. */
  capture?: {
    provider: string;
    capturedAt: string;
    widthPx: number;
    heightPx: number;
    groundSampleMmPerPx: number;
    reference: string;
    lines: string[];
  } | null;
};

function load(): AppState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return createInitialState();
    const parsed = JSON.parse(raw) as AppState;
    if (!parsed || parsed.version !== 1) return createInitialState();
    return normaliseState(parsed);
  } catch {
    return createInitialState();
  }
}

function withActivity(
  state: AppState,
  type: string,
  subjectType: ActivityEvent['subjectType'],
  subjectId: string,
  detail: string,
): ActivityEvent[] {
  return [{ id: uid(), at: nowIso(), type, subjectType, subjectId, detail }, ...state.activity].slice(0, 500);
}

/** The revision the job would be built from: the most recently accepted one. */
function acceptedRevisionFor(state: AppState, jobId: string): GeometryRevision | null {
  const accepted = state.geometryRevisions.filter(
    (revision) => revision.jobId === jobId && revision.state === 'ACCEPTED',
  );
  if (accepted.length === 0) return null;
  return accepted.reduce((newest, revision) => (revision.revision > newest.revision ? revision : newest));
}

/** The newest calculation recorded for a revision: the numbers a release would be made from. */
function newestSnapshotFor(state: AppState, jobId: string, revisionId: string): CalcSnapshot | null {
  const matching = state.snapshots.filter(
    (snapshot) => snapshot.jobId === jobId && snapshot.geometryRevisionId === revisionId,
  );
  if (matching.length === 0) return null;
  return matching.reduce((newest, snapshot) =>
    Date.parse(snapshot.createdAt) > Date.parse(newest.createdAt) ? snapshot : newest,
  );
}

/** What the job is calculated from right now: the accepted revision and its newest calculation. */
function approvalBindingFor(state: AppState, jobId: string): ApprovalBinding {
  const revision = acceptedRevisionFor(state, jobId);
  return {
    acceptedRevisionId: revision?.id ?? null,
    newestSnapshotId: revision ? (newestSnapshotFor(state, jobId, revision.id)?.id ?? null) : null,
  };
}

/** An approval covers one revision and one calculation; anything else withdraws it. */
function withdrawForGeometryChange(state: AppState, jobId: string, detail: string): AppState {
  const job = state.jobs.find((candidate) => candidate.id === jobId);
  if (!job?.operatorApproved) return state;
  const at = nowIso();
  return {
    ...state,
    jobs: state.jobs.map((candidate) =>
      candidate.id === jobId
        ? {
            ...candidate,
            operatorApproved: false,
            operatorApprovedAt: null,
            operatorApprovedFingerprint: null,
            operatorApprovedRevisionId: null,
            operatorApprovedSnapshotId: null,
            updatedAt: at,
          }
        : candidate,
    ),
    activity: withActivity(state, 'job.approval.withdrawn', 'job', jobId, detail),
  };
}

export type Actions = {
  updateCompany: (patch: Partial<Company>) => void;
  saveCustomer: (input: Partial<Customer> & { name: string }) => Customer;
  deleteCustomer: (id: string) => void;
  saveJob: (input: Partial<Job> & { customerId: string; title: string }) => Job;
  updateJob: (id: string, patch: Partial<Job>) => void;
  /** Records operator approval against the current roof geometry. */
  approveGeometry: (jobId: string) => { ok: boolean; message?: string };
  withdrawApproval: (jobId: string) => void;
  addPlane: (jobId: string, plane: Omit<Plane, 'id' | 'jobId'>) => void;
  updatePlane: (id: string, patch: Partial<Plane>) => void;
  deletePlane: (id: string) => void;
  upsertFlashing: (jobId: string, kind: FlashingKind, lengthMm: number, source?: Flashing['source']) => void;
  deleteFlashing: (id: string) => void;
  addEvidence: (
    jobId: string,
    input: {
      sourceKind: EvidenceKind;
      note: string;
      accuracyClaimMm: number | null;
      accuracyBasis: Evidence['accuracyBasis'];
      isVerified: boolean;
    },
  ) => Evidence;
  addMeasurement: (
    jobId: string,
    input: {
      evidenceId: string;
      kind: Measurement['kind'];
      label: string;
      valueMm: number;
      toleranceMm: number | null;
      grade: MeasurementGrade;
    },
  ) => void;
  deactivateMeasurement: (id: string) => void;
  saveProfile: (profile: CatalogueProfile) => { ok: boolean; message?: string };
  verifyCatalogueProfile: (profileId: string, input: { verifiedBy: string }) => { ok: boolean; message?: string };
  revokeCatalogueVerification: (profileId: string) => void;
  setCatalogueArchived: (profileId: string, archived: boolean) => void;
  saveEstimate: (jobId: string, lines: DocLine[], marginBp: number, labourCents: number) => Estimate;
  /** Saves a new estimate revision from a stale quote's line structure at the current geometry. */
  repriceQuote: (
    quoteId: string,
    lines: DocLine[],
    marginBp: number,
  ) => { ok: boolean; estimate?: Estimate; message?: string };
  issueQuote: (jobId: string, estimateId: string, validUntil: string | null) => { ok: boolean; message?: string };
  setQuoteStatus: (quoteId: string, status: Quote['status']) => { ok: boolean; message?: string };
  createInvoice: (jobId: string, quoteId: string | null) => { ok: boolean; message?: string };
  /** Replaces a stale draft with a fresh draft from the current quote, keeping the old one on record. */
  supersedeInvoice: (invoiceId: string, quoteId?: string | null) => { ok: boolean; message?: string };
  issueInvoice: (invoiceId: string) => { ok: boolean; message?: string };
  voidInvoice: (invoiceId: string, reason: string) => { ok: boolean; message?: string };
  addPayment: (
    jobId: string,
    input: { amountCents: number; method: Payment['method']; reference: string; receivedAt: string },
    idempotencyKey: string,
  ) => { ok: boolean; message?: string };
  allocatePayment: (paymentId: string, invoiceId: string, amountCents: number) => { ok: boolean; message?: string };
  recordSnapshot: (snapshot: Omit<CalcSnapshot, 'id' | 'createdAt'>) => void;
  stageAerialOutline: (staged: StagedAerialOutline) => void;
  takeStagedAerialOutline: (jobId: string) => StagedAerialOutline | null;
  saveGeometryRevision: (
    jobId: string,
    input: {
      outline: OutlinePoint[];
      planes: PlaneDraft[];
      provenance: GeometryProvenance;
      aiProposal: AiProposal | null;
      operatorEdits: number;
      featureOverrides?: { key: string; kind: string }[];
    },
  ) => { ok: boolean; message?: string; revision?: GeometryRevision };
  acceptGeometryRevision: (revisionId: string) => { ok: boolean; message?: string };
  deleteGeometryDraft: (revisionId: string) => { ok: boolean; message?: string };
  /** Re-reads the conflicts held on this device (another tab, or a reload, may have changed them). */
  refreshConflicts: () => void;
  /** Rebuilds a refused roof revision as a new draft on top of the current server version. */
  reapplyConflict: (conflictId: string) => { ok: boolean; message?: string; revisionId?: string };
  /** Throws the local proposal away, only after the operator has confirmed. */
  discardConflict: (conflictId: string) => { ok: boolean; message?: string };
  /** Keeps both versions and records that the operator is comparing them. */
  reviewConflict: (conflictId: string, note?: string) => { ok: boolean; message?: string };
  /**
   * Rebuilds a refused draft estimate or draft quote against the job as it stands now, and
   * returns the difference. Nothing is written: the operator accepts the result separately.
   */
  rederiveConflict: (
    conflictId: string,
    strategy: RederiveStrategy,
  ) => { ok: boolean; message?: string; diff?: CommercialDiff };
  /** Writes the rebuilt draft as a new estimate revision, then closes the conflict. */
  acceptRederive: (
    conflictId: string,
    strategy: RederiveStrategy,
  ) => { ok: boolean; message?: string; estimateId?: string };
  /** Replaces the workspace with a verified backup. Refused or failed restores change nothing. */
  restoreWorkspace: (backup: WorkspaceBackup) => Promise<{ ok: boolean; message?: string }>;
  resetWorkspace: () => void;
  loadSampleJob: () => void;
};

/** Provenance is captured with the document, so it must reflect the job's own profile. */
function profileFor(state: AppState, job: Job): CatalogueProfile | undefined {
  return state.catalogue.find((candidate) => candidate.id === job.profileId);
}

function isCatalogueVerified(state: AppState, job: Job): boolean {
  const profile = profileFor(state, job);
  return profile ? isOrderGrade(profile) : false;
}

function catalogueRevisionFor(state: AppState, job: Job): string | null {
  return profileFor(state, job)?.revision ?? null;
}

/** A new job starts on the best product the business already has on file. */
function defaultProfileId(state: AppState): string | null {
  const usable = state.catalogue.filter((profile) => profile.archivedAt === null);
  const verified = usable.find((profile) => isOrderGrade(profile));
  return (verified ?? usable[0])?.id ?? null;
}

/** The draft a refused payload carried, in the shape the recovery works with. */
function commercialProposalOf(payload: { upserts: Record<string, Record<string, unknown>[]> }): CommercialProposal | null {
  const [draft] = commercialDraftsIn(payload.upserts);
  if (!draft) return null;
  try {
    if (draft.kind === 'estimate') {
      return proposalFromEstimate(TABLE_PLANS.estimates.fromRow(draft.row) as Estimate);
    }
    return proposalFromQuote(TABLE_PLANS.quotes.fromRow(draft.row) as Quote);
  } catch {
    return null;
  }
}

/**
 * What this job prices at today: current roof, current specification, current labour rate, with
 * the margin the refused draft used. A draft cannot be rebuilt from data that is not there, so
 * the missing piece is reported instead of priced as zero.
 */
function currentPricingFor(state: AppState, jobId: string, marginBp: number): CurrentPricing {
  const gstApplied = state.company.gstRegistered === true;
  const base: CurrentPricing = {
    lines: [],
    labourCents: 0,
    areaMm2: 0,
    gstApplied,
    gstRateBp: state.company.gstRateBp,
    blockers: [],
  };
  const job = state.jobs.find((candidate) => candidate.id === jobId);
  if (!job) return { ...base, blockers: rebuildBlockers('missing-job') };
  const planes = state.planes.filter((plane) => plane.jobId === jobId);
  if (planes.length === 0) return { ...base, blockers: rebuildBlockers('no-roof') };
  const profile = profileFor(state, job) ?? null;
  if (!profile) return { ...base, blockers: rebuildBlockers('no-product') };

  const computation = computeJob({
    job,
    planes,
    flashings: state.flashings.filter((flashing) => flashing.jobId === jobId),
    measurements: state.measurements.filter((measurement) => measurement.jobId === jobId),
    profile,
  });
  const lines: DocLine[] = computation.bom.lines.map((line) => ({
    key: line.key,
    description: line.description,
    qtyMicro: line.quantityMicro,
    unit: line.unit,
    unitPriceCents: applyMargin(line.unitPriceCents, marginBp),
    isPlaceholder: line.isPlaceholder,
  }));
  const areaM2Micro = Math.round((computation.areaMm2 / (MM_PER_M * MM_PER_M)) * 1_000_000);
  return {
    ...base,
    lines,
    labourCents: Math.round((areaM2Micro * state.company.labourRateCentsPerM2) / 1_000_000),
    areaMm2: computation.areaMm2,
  };
}

function buildEstimate(
  state: AppState,
  jobId: string,
  lines: DocLine[],
  marginBp: number,
  labourCents: number,
): Estimate {
  return {
    id: uid(),
    jobId,
    revision: state.estimates.filter((e) => e.jobId === jobId).length + 1,
    lines,
    marginBp,
    labourCents,
    totals: totalsFor(lines, labourCents, {
      gstApplied: state.company.gstRegistered === true,
      gstRateBp: state.company.gstRateBp,
    }),
    fingerprint: fingerprint({ lines, marginBp, labourCents }),
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
}

export type SyncState = {
  mode: 'local' | 'remote';
  status: 'loading' | 'ready' | 'saving' | 'error';
  error: string | null;
  lastSavedAt: string | null;
  /** The device has no connection, so the screen is showing the saved copy. */
  offline: boolean;
  /** Changes accepted on this device that have not reached the database yet. */
  pending: number;
  /** Refused changes held on this device, waiting for the operator to decide. */
  conflicts: number;
  /** When the device copy was last written. */
  savedCopyAt: string | null;
};

type StoreValue = {
  state: AppState;
  actions: Actions;
  /** Unresolved and resolved conflicts held on this device, newest first. */
  conflicts: QueuedConflict[];
  sync: SyncState & { retry: () => void; dismissError: () => void };
};

const StoreContext = createContext<StoreValue | null>(null);

/**
 * A remote workspace starts empty: showing example data before the database has
 * answered would be indistinguishable from real records.
 */
function emptyState(): AppState {
  const base = createInitialState();
  return {
    ...base,
    company: { ...base.company, id: '' },
    catalogue: [],
    catalogueRevisions: [],
    activity: [],
  };
}

type Boot = { state: AppState; sync: SyncState };

/**
 * The device copy is shown immediately, so a job opened in a roof cavity or a
 * basement does not wait for a connection that is not there. The database is
 * still read in the background and replaces it when it answers.
 */
function bootState(): Boot {
  if (!isSupabaseConfigured) {
    return {
      state: load(),
      sync: {
        mode: 'local',
        status: 'ready',
        error: null,
        lastSavedAt: null,
        offline: false,
        pending: 0,
        conflicts: unresolvedConflicts(readConflicts(browserStore())).length,
        savedCopyAt: null,
      },
    };
  }

  const store = browserStore();
  const cached = readCache(store);
  const pending = readOutbox(store).length;
  const conflicts = unresolvedConflicts(readConflicts(store)).length;

  return {
    state: cached ? normaliseState(cached.state) : emptyState(),
    sync: {
      mode: 'remote',
      status: cached ? 'ready' : 'loading',
      error: null,
      lastSavedAt: null,
      offline: !isOnline(),
      conflicts,
      pending,
      savedCopyAt: cached?.savedAt ?? null,
    },
  };
}

export function AppStoreProvider({ children }: { children: ReactNode }) {
  const stagedAerial = useRef<StagedAerialOutline | null>(null);
  const [boot] = useState(bootState);
  const [state, applyState] = useState<AppState>(boot.state);
  const stateRef = useRef(state);
  stateRef.current = state;

  const [sync, setSync] = useState<SyncState>(boot.sync);

  // Conflicts are device-local work, not workspace records: they live beside the queue and are
  // read before the first render, so a reload never hides a change that was refused.
  const [conflicts, setConflicts] = useState<QueuedConflict[]>(() => readConflicts(browserStore()));

  const [reloadToken, setReloadToken] = useState(0);
  const loadingRef = useRef(sync.status === 'loading');
  loadingRef.current = sync.status === 'loading';
  const writeSequence = useRef(0);
  // Writes are serialised and each one is settled, so a restore can await its own save;
  // the write itself decides whether to send now or queue for later.
  const deliverRef = useRef<(before: AppState, after: AppState) => Promise<void>>(async () => undefined);
  const queue = useRef(createWriteQueue((before, after) => deliverRef.current(before, after)));
  const deviceStore = useRef(browserStore());
  const draining = useRef(false);

  useEffect(() => {
    if (isSupabaseConfigured) return;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      // Storage unavailable or full: the session still works, it is simply not persisted.
    }
  }, [state]);

  // A tab closed or reloaded keeps the workspace it was showing, even if the last write
  // never got the chance to reach the queue.
  useEffect(() => {
    if (!isSupabaseConfigured) return;
    const keep = () => writeCache(deviceStore.current, stateRef.current);
    window.addEventListener('pagehide', keep);
    return () => window.removeEventListener('pagehide', keep);
  }, []);

  const setConflictList = useCallback((next: QueuedConflict[]) => {
    setConflicts(next);
    setSync((current) => ({ ...current, conflicts: unresolvedConflicts(next).length }));
  }, []);

  const refreshConflicts = useCallback(() => {
    setConflictList(readConflicts(deviceStore.current));
  }, [setConflictList]);

  /**
   * Keeps a refused change, then reads what the server holds so both versions can be shown.
   *
   * The change is written down before the server is read: if the read fails, or the connection
   * drops mid-way, the operator's work is already safe and only the comparison is missing.
   */
  const preserveConflict = useCallback(
    async (entry: QueuedSave, failure: SaveFailure): Promise<ConflictDecision> => {
      const store = deviceStore.current;
      const record = recordConflict(store, entry, failure);
      setConflictList(readConflicts(store));

      if (!record.jobId) return 'preserved';
      try {
        const server = await readJobServerState(record.jobId);
        const settled = withServerEvidence(failure, entry, server);
        if (settled.kind === 'duplicate') {
          // The database already held this exact change: the acknowledgement was all that was
          // lost. Nothing to recover, so the record goes and the queue treats it as applied.
          setConflictList(resolveConflict(store, record.id, 'discarded', { note: 'Already applied by the database.' }));
          return 'applied';
        }
        setConflictList(attachServerState(store, record.id, server));
      } catch {
        // The conflict stands without the server's side of the story.
      }
      return 'preserved';
    },
    [setConflictList],
  );

  /** Replays queued changes oldest first; stops at the first transport failure. */
  const drain = useCallback(async () => {
    const store = deviceStore.current;
    if (!isSupabaseConfigured || !store || draining.current) return;
    if (readOutbox(store).length === 0) return;

    draining.current = true;
    setSync((current) => ({ ...current, status: 'saving', error: null }));
    try {
      const outcome = await drainOutbox(store, sendSavePayload, preserveConflict);
      const savedAt = writeCache(store, stateRef.current);

      if (outcome.conflicts.length > 0) {
        const detail = outcome.conflicts.map((conflict) => `${conflict.label}: ${conflict.reason}`).join(' ');
        setSync((current) => ({
          ...current,
          status: 'error',
          error: `The database refused a queued change. Your work is kept on this device. ${detail}`,
          pending: outcome.remaining.length,
          conflicts: unresolvedConflicts(readConflicts(store)).length,
          offline: outcome.offline,
          savedCopyAt: savedAt ?? current.savedCopyAt,
        }));
        // Nothing is left to replay: show what the database really holds.
        if (outcome.remaining.length === 0) {
          loadWorkspace()
            .then((loaded) => {
              stateRef.current = loaded;
              applyState(loaded);
            })
            .catch(() => undefined);
        }
        return;
      }

      if (outcome.offline) {
        setSync((current) => ({
          ...current,
          status: 'ready',
          error: null,
          offline: true,
          pending: outcome.remaining.length,
          savedCopyAt: savedAt ?? current.savedCopyAt,
        }));
        return;
      }

      const lastSavedAt = new Date().toISOString();
      setSync((current) => ({
        ...current,
        status: 'ready',
        error: null,
        offline: false,
        pending: 0,
        lastSavedAt,
        savedCopyAt: savedAt ?? current.savedCopyAt,
      }));
    } finally {
      draining.current = false;
    }
  }, [preserveConflict]);

  useEffect(() => {
    if (!isSupabaseConfigured) return;
    let cancelled = false;
    // A device copy is already on screen: refreshing must not blank it.
    setSync((current) =>
      current.savedCopyAt ? { ...current, error: null } : { ...current, status: 'loading', error: null },
    );

    loadWorkspace()
      .then((loaded) => {
        if (cancelled) return;
        const queued = readOutbox(deviceStore.current);
        if (queued.length > 0) {
          // Queued changes are newer than the database and are replayed next.
          setSync((current) => ({ ...current, status: 'ready', error: null, offline: !isOnline(), pending: queued.length }));
          void drain();
          return;
        }
        stateRef.current = loaded;
        applyState(loaded);
        const savedAt = writeCache(deviceStore.current, loaded);
        setSync((current) => ({
          ...current,
          status: 'ready',
          error: null,
          offline: !isOnline(),
          pending: 0,
          savedCopyAt: savedAt ?? current.savedCopyAt,
        }));
        // A browser that previously ran in local mode still holds a device-only copy.
        // Once the shared workspace has answered, that copy is stale and unmanaged.
        try {
          localStorage.removeItem(STORAGE_KEY);
        } catch {
          // Storage may be unavailable; nothing depends on this cleanup.
        }
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        const cached = readCache(deviceStore.current);
        if (cached && isNetworkFailure(error)) {
          // Offline with a device copy is a working state, not an error.
          setSync((current) => ({
            ...current,
            status: 'ready',
            error: null,
            offline: true,
            savedCopyAt: cached.savedAt,
            pending: readOutbox(deviceStore.current).length,
          }));
          return;
        }
        setSync((current) => ({
          ...current,
          status: 'error',
          error: describeFailure(error),
          offline: isNetworkFailure(error),
        }));
      });

    return () => {
      cancelled = true;
    };
  }, [drain, reloadToken]);

  useEffect(() => {
    if (!isSupabaseConfigured) return;
    const handleOnline = () => {
      setSync((current) => ({ ...current, offline: false }));
      void drain();
    };
    const handleOffline = () => setSync((current) => ({ ...current, offline: true }));
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [drain]);

  useEffect(() => {
    // Retrying on a timer covers a database that was briefly unreachable while the
    // device stayed online; a browser that goes offline resumes on the online event.
    if (!isSupabaseConfigured || sync.pending === 0) return;
    const timer = window.setInterval(() => void drain(), 15_000);
    return () => window.clearInterval(timer);
  }, [drain, sync.pending]);

  /**
   * Sends one change: straight to the database when it is reachable and nothing is already
   * waiting, otherwise into the queue so the order the operator worked in is preserved.
   *
   * A transport failure queues the change and resolves — the work is safe on this device.
   * A refusal throws, so the caller rolls the screen back and says what was refused.
   */
  const deliver = useCallback(async (before: AppState, after: AppState) => {
    const store = deviceStore.current;
    const payload = buildSavePayload(before, after);
    if (!payload) return;

    const online = isOnline();
    const queued = readOutbox(store);

    if (!online || queued.length > 0) {
      const waiting = enqueue(store, payload);
      const savedAt = writeCache(store, stateRef.current);
      setSync((current) => ({
        ...current,
        status: 'ready',
        error: null,
        offline: !online,
        pending: waiting.length,
        savedCopyAt: savedAt ?? current.savedCopyAt,
      }));
      return;
    }

    try {
      await sendSavePayload(payload);
    } catch (error) {
      if (!isNetworkFailure(error)) throw error;
      const waiting = enqueue(store, payload);
      const savedAt = writeCache(store, stateRef.current);
      setSync((current) => ({
        ...current,
        status: 'ready',
        error: null,
        offline: true,
        pending: waiting.length,
        savedCopyAt: savedAt ?? current.savedCopyAt,
      }));
      return;
    }

    const savedAt = writeCache(store, stateRef.current);
    setSync((current) => ({
      ...current,
      status: 'ready',
      error: null,
      offline: false,
      pending: 0,
      savedCopyAt: savedAt ?? current.savedCopyAt,
    }));
  }, []);
  deliverRef.current = deliver;

  /**
   * Applies a change immediately, then writes it. The returned promise settles when this
   * write has been confirmed, queued for the connection to come back, or refused, so an
   * action that must not claim success early — a restore — can await it; actions that
   * ignore it behave exactly as before.
   */
  const commit = useCallback(
    createOptimisticCommit({
      read: () => stateRef.current,
      present: (next) => {
        stateRef.current = next;
        applyState(next);
      },
      remote: () => isSupabaseConfigured,
      queue: queue.current,
      nextTicket: () => ++writeSequence.current,
      isLatest: (ticket) => ticket === writeSequence.current,
      onSaving: () => setSync((current) => ({ ...current, status: 'saving', error: null })),
      onSaved: () =>
        setSync((current) => ({ ...current, status: 'ready', lastSavedAt: new Date().toISOString() })),
      onFailed: (message) => setSync((current) => ({ ...current, status: 'error', error: message })),
      // The save is one transaction, so nothing was written; re-read anyway so the screen
      // shows what the database holds rather than what we hoped it held.
      reload: () => {
        loadWorkspace()
          .then((loaded) => {
            stateRef.current = loaded;
            applyState(loaded);
          })
          .catch(() => undefined);
      },
    }),
    [],
  );

  const restoreRunner = useRef(
    createRestoreRunner({
      current: () => stateRef.current,
      mode: () => (isSupabaseConfigured ? 'remote' : 'local'),
      ready: () => !loadingRef.current,
      pendingWork: () => ({
        queued: readOutbox(deviceStore.current).length,
        conflicts: unresolvedConflicts(readConflicts(deviceStore.current)).length,
      }),
      apply: (state) => commit(() => state),
    }),
  );

  const retry = useCallback(() => {
    void drain();
    setReloadToken((token) => token + 1);
  }, [drain]);
  const dismissError = useCallback(() => setSync((current) => ({ ...current, status: 'ready', error: null })), []);

  const actions = useMemo<Actions>(() => {
    const nextDocNumber = (prefix: string, existing: { number: string }[]) => {
      const numbers = existing.map((doc) => Number(doc.number.replace(/\D/g, ''))).filter((n) => Number.isFinite(n));
      const max = numbers.length > 0 ? Math.max(...numbers) : 0;
      return `${prefix}-${String(max + 1).padStart(4, '0')}`;
    };

    const buildDraftInvoice = (prev: AppState, jobId: string, quote: Quote | null): Invoice => ({
      id: uid(),
      jobId,
      number: nextDocNumber('INV', prev.invoices),
      quoteId: quote?.id ?? null,
      status: 'draft',
      lines: quote?.lines ?? [],
      totals: quote?.totals ?? { subtotalCents: 0, gstCents: 0, totalCents: 0 },
      gstRegisteredSnapshot: prev.company.gstRegistered,
      gstRateBp: prev.company.gstRateBp,
      issuedAt: null,
      dueDate: null,
      voidReason: null,
      fingerprint: '',
      geometryFingerprint: quote?.geometryFingerprint ?? null,
      supersededByInvoiceId: null,
      snapshot: null,
      createdAt: nowIso(),
    });

    return {
      updateCompany: (patch) =>
        commit((prev) => ({
          ...prev,
          company: { ...prev.company, ...patch },
          activity: withActivity(prev, 'company.updated', 'company', prev.company.id, 'Company settings updated.'),
        })),

      saveCustomer: (input) => {
        const existing = input.id ? stateRef.current.customers.find((c) => c.id === input.id) : undefined;
        const customer: Customer = {
          id: existing?.id ?? uid(),
          name: input.name,
          contactName: input.contactName ?? existing?.contactName ?? '',
          email: input.email ?? existing?.email ?? '',
          phone: input.phone ?? existing?.phone ?? '',
          address: input.address ?? existing?.address ?? '',
          notes: input.notes ?? existing?.notes ?? '',
          sourceType: (input.sourceType ?? existing?.sourceType ?? 'REAL') as SourceType,
          createdAt: existing?.createdAt ?? nowIso(),
          updatedAt: nowIso(),
        };
        commit((prev) => ({
          ...prev,
          customers: existing ? prev.customers.map((c) => (c.id === customer.id ? customer : c)) : [customer, ...prev.customers],
          activity: withActivity(prev, existing ? 'customer.updated' : 'customer.created', 'customer', customer.id, customer.name),
        }));
        return customer;
      },

      deleteCustomer: (id) => {
        const linkedJobs = stateRef.current.jobs.filter((job) => job.customerId === id);
        if (linkedJobs.length > 0) {
          setSync((current) => ({
            ...current,
            status: 'error',
            error: `This customer has ${linkedJobs.length} job${linkedJobs.length === 1 ? '' : 's'} on record. Jobs keep their customer, so remove or reassign those jobs first.`,
          }));
          return;
        }
        commit((prev) => ({
          ...prev,
          customers: prev.customers.filter((c) => c.id !== id),
          activity: withActivity(prev, 'customer.deleted', 'customer', id, 'Customer removed.'),
        }));
      },

      saveJob: (input) => {
        const existing = input.id ? stateRef.current.jobs.find((j) => j.id === input.id) : undefined;
        const job: Job = {
          id: existing?.id ?? uid(),
          customerId: input.customerId,
          jobNumber:
            input.jobNumber?.trim() || existing?.jobNumber || `J-${String(stateRef.current.jobs.length + 1).padStart(4, '0')}`,
          title: input.title,
          siteAddress: input.siteAddress ?? existing?.siteAddress ?? '',
          status: (input.status ?? existing?.status ?? 'draft') as Job['status'],
          notes: input.notes ?? existing?.notes ?? '',
          sourceType: (input.sourceType ?? existing?.sourceType ?? 'REAL') as SourceType,
          profileId: input.profileId ?? existing?.profileId ?? defaultProfileId(stateRef.current),
          gutterOverhangMm:
            input.gutterOverhangMm ?? existing?.gutterOverhangMm ?? DEFAULT_GUTTER_OVERHANG_MM,
          colour: input.colour === undefined ? (existing?.colour ?? null) : normaliseColour(input.colour),
          requiredBy:
            input.requiredBy === undefined ? (existing?.requiredBy ?? null) : normaliseRequiredBy(input.requiredBy),
          crsEpsg: input.crsEpsg ?? existing?.crsEpsg ?? null,
          operatorApproved: input.operatorApproved ?? existing?.operatorApproved ?? false,
          operatorApprovedAt: input.operatorApprovedAt ?? existing?.operatorApprovedAt ?? null,
          operatorApprovedFingerprint:
            input.operatorApprovedFingerprint ?? existing?.operatorApprovedFingerprint ?? null,
          operatorApprovedRevisionId:
            input.operatorApprovedRevisionId ?? existing?.operatorApprovedRevisionId ?? null,
          operatorApprovedSnapshotId:
            input.operatorApprovedSnapshotId ?? existing?.operatorApprovedSnapshotId ?? null,
          createdAt: existing?.createdAt ?? nowIso(),
          updatedAt: nowIso(),
        };
        commit((prev) => ({
          ...prev,
          jobs: existing ? prev.jobs.map((j) => (j.id === job.id ? job : j)) : [job, ...prev.jobs],
          activity: withActivity(prev, existing ? 'job.updated' : 'job.created', 'job', job.id, `${job.jobNumber} · ${job.title}`),
        }));
        return job;
      },

      updateJob: (id, patch) => {
        // Approval is a statement about one geometry, so it is only ever set by
        // approveGeometry, which records the fingerprint it applied to.
        const safe = { ...patch };
        delete safe.operatorApproved;
        delete safe.operatorApprovedAt;
        delete safe.operatorApprovedFingerprint;
        delete safe.operatorApprovedRevisionId;
        delete safe.operatorApprovedSnapshotId;
        commit((prev) => ({
          ...prev,
          jobs: prev.jobs.map((j) => (j.id === id ? { ...j, ...safe, updatedAt: nowIso() } : j)),
        }));
      },

      approveGeometry: (jobId) => {
        const current = stateRef.current;
        const job = current.jobs.find((j) => j.id === jobId);
        if (!job) return { ok: false, message: 'Job not found.' };
        const planes = current.planes.filter((p) => p.jobId === jobId);
        if (planes.length === 0) {
          return { ok: false, message: 'Capture at least one roof plane before recording approval.' };
        }
        const revision = acceptedRevisionFor(current, jobId);
        if (!revision) {
          return {
            ok: false,
            message:
              'Accept a roof geometry revision before recording approval. The approval has to name the revision the roof would be built from.',
          };
        }
        const snapshot = newestSnapshotFor(current, jobId, revision.id);
        if (!snapshot) {
          return {
            ok: false,
            message: `Record a calculation for revision ${revision.revision} before approving it. The approval has to name the numbers the roof would be cut from.`,
          };
        }
        const geometryFingerprint = geometryApprovalFingerprint(planes);
        const at = nowIso();
        commit((prev) => ({
          ...prev,
          jobs: prev.jobs.map((j) =>
            j.id === jobId
              ? {
                  ...j,
                  operatorApproved: true,
                  operatorApprovedAt: at,
                  operatorApprovedFingerprint: geometryFingerprint,
                  operatorApprovedRevisionId: revision.id,
                  operatorApprovedSnapshotId: snapshot.id,
                  updatedAt: at,
                }
              : j,
          ),
          activity: withActivity(
            prev,
            'job.approval.recorded',
            'job',
            jobId,
            `Revision ${revision.revision} and its calculation approved by the operator (${planes.length} plane${
              planes.length === 1 ? '' : 's'
            }).`,
          ),
        }));
        return { ok: true };
      },

      withdrawApproval: (jobId) =>
        commit((prev) => {
          const job = prev.jobs.find((j) => j.id === jobId);
          const detail = job?.operatorApprovedRevisionId
            ? `Approval withdrawn for roof revision ${job.operatorApprovedRevisionId}.`
            : job?.operatorApprovedFingerprint
              ? `Approval withdrawn for roof revision ${job.operatorApprovedFingerprint.slice(0, 12)}.`
              : 'Operator approval withdrawn.';
          return {
            ...prev,
            jobs: prev.jobs.map((j) =>
              j.id === jobId
                ? {
                    ...j,
                    operatorApproved: false,
                    operatorApprovedAt: null,
                    operatorApprovedFingerprint: null,
                    operatorApprovedRevisionId: null,
                    operatorApprovedSnapshotId: null,
                    updatedAt: nowIso(),
                  }
                : j,
            ),
            activity: withActivity(prev, 'job.approval.withdrawn', 'job', jobId, detail),
          };
        }),

      addPlane: (jobId, plane) =>
        commit((prev) => ({
          ...prev,
          planes: [...prev.planes, { ...plane, id: uid(), jobId }],
          activity: withActivity(prev, 'roof.plane.added', 'job', jobId, `Plane ${plane.ref} captured.`),
        })),

      updatePlane: (id, patch) =>
        commit((prev) => ({ ...prev, planes: prev.planes.map((p) => (p.id === id ? { ...p, ...patch } : p)) })),

      deletePlane: (id) =>
        commit((prev) => ({
          ...prev,
          planes: prev.planes.filter((p) => p.id !== id),
          activity: withActivity(
            prev,
            'roof.plane.removed',
            'job',
            String(prev.planes.find((p) => p.id === id)?.jobId ?? ''),
            'Plane removed.',
          ),
        })),

      upsertFlashing: (jobId, kind, lengthMm, source = 'ENTERED') =>
        commit((prev) => {
          const existing = prev.flashings.find((f) => f.jobId === jobId && f.kind === kind);
          if (existing) {
            return {
              ...prev,
              flashings: prev.flashings.map((f) => (f.id === existing.id ? { ...f, lengthMm, source } : f)),
            };
          }
          return { ...prev, flashings: [...prev.flashings, { id: uid(), jobId, kind, lengthMm, source }] };
        }),

      deleteFlashing: (id) => commit((prev) => ({ ...prev, flashings: prev.flashings.filter((f) => f.id !== id) })),

      addEvidence: (jobId, input) => {
        const evidence: Evidence = {
          id: uid(),
          jobId,
          sourceKind: input.sourceKind,
          note: input.note,
          accuracyClaimMm: input.accuracyClaimMm,
          accuracyBasis: input.accuracyBasis,
          isVerified: input.isVerified,
          createdAt: nowIso(),
        };
        commit((prev) => ({
          ...prev,
          evidence: [evidence, ...prev.evidence],
          activity: withActivity(prev, 'measurement.evidence.added', 'job', jobId, `${input.sourceKind} evidence recorded.`),
        }));
        return evidence;
      },

      addMeasurement: (jobId, input) =>
        commit((prev) => ({
          ...prev,
          measurements: [
            {
              id: uid(),
              jobId,
              evidenceId: input.evidenceId,
              kind: input.kind,
              label: input.label,
              valueMm: input.valueMm,
              toleranceMm: input.toleranceMm,
              grade: input.grade,
              isActive: true,
              createdAt: nowIso(),
            },
            ...prev.measurements,
          ],
          activity: withActivity(prev, 'measurement.recorded', 'job', jobId, `${input.label} · ${input.valueMm} mm · ${input.grade}`),
        })),

      deactivateMeasurement: (id) =>
        commit((prev) => ({
          ...prev,
          measurements: prev.measurements.map((m) => (m.id === id ? { ...m, isActive: false } : m)),
          activity: withActivity(
            prev,
            'measurement.superseded',
            'job',
            String(prev.measurements.find((m) => m.id === id)?.jobId ?? ''),
            'Measurement superseded; the original remains on record.',
          ),
        })),

      saveProfile: (profile) => {
        const current = stateRef.current;
        const existing = current.catalogue.find((candidate) => candidate.id === profile.id);

        if (!existing) {
          const created: CatalogueProfile = {
            ...profile,
            revision: profile.revision || '1',
            archivedAt: null,
            verificationState: deriveVerificationState(profile),
          };
          commit((prev) => ({
            ...prev,
            catalogue: [...prev.catalogue, created],
            activity: withActivity(
              prev,
              'catalogue.created',
              'catalogue',
              created.id,
              `${created.name} added as an unverified record.`,
            ),
          }));
          return { ok: true };
        }

        const references = catalogueReferences(existing.id, current);
        const isReferenced = references.jobs.length > 0 || references.calculations.length > 0;
        const changes = specificationOf(profile);
        try {
          const { profile: saved, superseded } = applyCatalogueEdit(existing, changes, {
            now: nowIso(),
            isReferenced,
            makeRevisionId: uid,
          });
          if (saved === existing) return { ok: true };
          commit((prev) => ({
            ...prev,
            catalogue: prev.catalogue.map((candidate) => (candidate.id === saved.id ? saved : candidate)),
            catalogueRevisions: superseded ? [...prev.catalogueRevisions, superseded] : prev.catalogueRevisions,
            activity: withActivity(
              prev,
              superseded ? 'catalogue.revised' : 'catalogue.updated',
              'catalogue',
              saved.id,
              superseded
                ? `${saved.name}: revision ${superseded.revision} kept, revision ${saved.revision} saved and awaiting verification.`
                : `${saved.name} updated.`,
            ),
          }));
          return { ok: true };
        } catch (error) {
          if (error instanceof CatalogueError) return { ok: false, message: error.message };
          throw error;
        }
      },

      verifyCatalogueProfile: (profileId, input) => {
        const current = stateRef.current;
        const existing = current.catalogue.find((candidate) => candidate.id === profileId);
        if (!existing) return { ok: false, message: 'That product is no longer in the catalogue.' };
        let verified: CatalogueProfile;
        try {
          verified = verifyProfile(existing, { verifiedAt: nowIso(), verifiedBy: input.verifiedBy });
        } catch (error) {
          if (error instanceof CatalogueError) return { ok: false, message: error.message };
          throw error;
        }
        commit((prev) => ({
          ...prev,
          catalogue: prev.catalogue.map((candidate) => (candidate.id === verified.id ? verified : candidate)),
          activity: withActivity(
            prev,
            'catalogue.verified',
            'catalogue',
            verified.id,
            `${verified.name} revision ${verified.revision} verified against “${verified.sourceDocument}” by ${verified.verifiedBy}.`,
          ),
        }));
        return { ok: true };
      },

      revokeCatalogueVerification: (profileId) => {
        commit((prev) => ({
          ...prev,
          catalogue: prev.catalogue.map((candidate) =>
            candidate.id === profileId ? revokeVerification(candidate) : candidate,
          ),
          activity: withActivity(
            prev,
            'catalogue.verification.withdrawn',
            'catalogue',
            profileId,
            'Verification withdrawn; the record stays on file.',
          ),
        }));
      },

      setCatalogueArchived: (profileId, archived) => {
        const at = archived ? nowIso() : null;
        commit((prev) => ({
          ...prev,
          catalogue: prev.catalogue.map((candidate) =>
            candidate.id === profileId ? archiveProfile(candidate, at) : candidate,
          ),
          activity: withActivity(
            prev,
            archived ? 'catalogue.archived' : 'catalogue.restored',
            'catalogue',
            profileId,
            archived ? 'Product archived; it can no longer be chosen for new work.' : 'Product restored.',
          ),
        }));
      },

      saveEstimate: (jobId, lines, marginBp, labourCents) => {
        const estimate = buildEstimate(stateRef.current, jobId, lines, marginBp, labourCents);
        commit((prev) => ({
          ...prev,
          estimates: [estimate, ...prev.estimates],
          activity: withActivity(prev, 'estimate.saved', 'estimate', estimate.id, `Estimate revision ${estimate.revision}.`),
        }));
        return estimate;
      },

      repriceQuote: (quoteId, lines, marginBp) => {
        const current = stateRef.current;
        const quote = current.quotes.find((candidate) => candidate.id === quoteId);
        if (!quote) return { ok: false, message: 'Quote not found.' };
        const planes = current.planes.filter((plane) => plane.jobId === quote.jobId);
        if (quoteGeometryState(quote, planes).state === 'CURRENT') {
          return { ok: false, message: 'This quote already matches the current roof revision.' };
        }
        if (lines.length === 0) return { ok: false, message: 'There are no current priced lines to re-price from.' };
        // The old quote is never edited: re-pricing creates a new estimate revision so the
        // customer's original document and its fingerprint remain on record.
        const estimate = buildEstimate(current, quote.jobId, lines, marginBp, 0);
        commit((prev) => ({
          ...prev,
          estimates: [estimate, ...prev.estimates],
          activity: withActivity(
            prev,
            'estimate.repriced',
            'estimate',
            estimate.id,
            `Estimate revision ${estimate.revision} re-priced from quote ${quote.number} at the current roof revision.`,
          ),
        }));
        return { ok: true, estimate };
      },

      issueQuote: (jobId, estimateId, validUntil) => {
        const current = stateRef.current;
        const estimate = current.estimates.find((e) => e.id === estimateId);
        if (!estimate) return { ok: false, message: 'Estimate not found.' };
        const job = current.jobs.find((j) => j.id === jobId);
        if (!job) return { ok: false, message: 'Job not found.' };
        // A quote is a commercial release of the geometry it was priced from.
        const planes = current.planes.filter((plane) => plane.jobId === jobId);
        const approvalBlocker = releaseBlocker(job, planes, approvalBindingFor(current, jobId));
        if (approvalBlocker) return { ok: false, message: approvalBlocker };
        const geometryFingerprint = geometryApprovalFingerprint(planes);
        // One revision, one quote. Without this a double tap on Issue quote produced two live
        // documents with different numbers for the same priced revision.
        // The same priced revision must not reach the customer twice. The estimate link covers the
        // current session; identical lines against the same approved roof still catch a repeat
        // after a reload, when the stored quote has no estimate link.
        const sameOffer = (q: Quote) =>
          q.jobId === jobId &&
          q.status !== 'declined' &&
          q.geometryFingerprint === geometryFingerprint &&
          q.lines.length === estimate.lines.length &&
          q.lines.every(
            (line, index) =>
              line.description === estimate.lines[index].description &&
              line.qtyMicro === estimate.lines[index].qtyMicro &&
              line.unitPriceCents === estimate.lines[index].unitPriceCents,
          );
        const alreadyQuoted = current.quotes.find((q) => q.estimateId === estimateId) ?? current.quotes.find(sameOffer);
        if (alreadyQuoted) {
          return { ok: false, message: `Revision ${estimate.revision} was already issued as quote ${alreadyQuoted.number}.` };
        }
        const gst = decideGst(current.company);
        if (!gst.ok) return { ok: false, message: gst.message };
        const gstApplied = gst.applied;
        commit((prev) => {
          const estimate = prev.estimates.find((e) => e.id === estimateId);
          if (!estimate) return prev;
          const totals = computeTotals(
            estimate.lines.map((line) => ({ qtyMicro: line.qtyMicro, unitPriceCents: line.unitPriceCents })),
            { gstRateBp: prev.company.gstRateBp, gstApplied },
          );
          const job = prev.jobs.find((j) => j.id === jobId);
          if (!job) return prev;
          const draft: Quote = {
            id: uid(),
            jobId,
            estimateId,
            number: nextDocNumber('Q', prev.quotes),
            revision: prev.quotes.filter((q) => q.jobId === jobId).length + 1,
            status: 'issued',
            lines: estimate.lines,
            totals: {
              subtotalCents: totals.subtotalCents + estimate.labourCents,
              gstCents: totals.gstCents,
              totalCents: totals.totalCents + estimate.labourCents,
            },
            gstApplied,
            gstRateBp: prev.company.gstRateBp,
            issuedAt: nowIso(),
            validUntil,
            fingerprint: '',
            geometryFingerprint,
            snapshot: null,
            createdAt: nowIso(),
          };
          const snapshot = captureQuoteSnapshot({
            quote: draft,
            job,
            customer: prev.customers.find((c) => c.id === job.customerId),
            company: prev.company,
            catalogueVerified: isCatalogueVerified(prev, job),
            catalogueRevision: catalogueRevisionFor(prev, job),
          });
          const quote: Quote = { ...draft, snapshot, fingerprint: snapshot.fingerprint };
          return {
            ...prev,
            quotes: [quote, ...prev.quotes],
            jobs: prev.jobs.map((j) => (j.id === jobId ? { ...j, status: 'quoted', updatedAt: nowIso() } : j)),
            activity: withActivity(prev, 'quote.issued', 'quote', quote.id, `${quote.number} issued.`),
          };
        });
        return { ok: true };
      },

      setQuoteStatus: (quoteId, status) => {
        const current = stateRef.current;
        const quote = current.quotes.find((q) => q.id === quoteId);
        if (!quote || quote.status === 'draft') {
          return { ok: false, message: 'Only issued quotes can be accepted or declined.' };
        }
        if (status === 'accepted') {
          const blocker = quoteReleaseBlocker(quote, current.planes.filter((plane) => plane.jobId === quote.jobId));
          if (blocker) return { ok: false, message: blocker };
        }
        commit((prev) => {
          const quote = prev.quotes.find((q) => q.id === quoteId);
          if (!quote || quote.status === 'draft') return prev;
          return {
            ...prev,
            quotes: prev.quotes.map((q) => (q.id === quoteId ? { ...q, status } : q)),
            jobs: prev.jobs.map((j) =>
              j.id === quote.jobId ? { ...j, status: status === 'accepted' ? 'won' : 'lost', updatedAt: nowIso() } : j,
            ),
            activity: withActivity(prev, `quote.${status}`, 'quote', quoteId, `Quote ${quote.number} ${status}.`),
          };
        });
        return { ok: true };
      },

      createInvoice: (jobId, quoteId) => {
        const current = stateRef.current;
        const quote = quoteId ? current.quotes.find((q) => q.id === quoteId) : null;
        if (quoteId && !quote) return { ok: false, message: 'Quote not found.' };
        if (quote && quote.jobId !== jobId) return { ok: false, message: 'That quote belongs to a different job.' };
        if (quote) {
          const blocker = quoteReleaseBlocker(quote, current.planes.filter((plane) => plane.jobId === jobId));
          if (blocker) return { ok: false, message: blocker };
          // A quote is billed once. Superseded and voided invoices are history, not a live bill,
          // so a replacement after a supersede still goes through.
          const live = current.invoices.find(
            (invoice) => invoice.quoteId === quoteId && (invoice.status === 'draft' || invoice.status === 'issued'),
          );
          if (live) return { ok: false, message: `Quote ${quote.number} is already on invoice ${live.number}.` };
        }
        commit((prev) => {
          const quote = prev.quotes.find((q) => q.id === quoteId) ?? null;
          const invoice = buildDraftInvoice(prev, jobId, quote);
          return {
            ...prev,
            invoices: [invoice, ...prev.invoices],
            activity: withActivity(prev, 'invoice.drafted', 'invoice', invoice.id, `${invoice.number} drafted.`),
          };
        });
        return { ok: true };
      },

      supersedeInvoice: (invoiceId, quoteId) => {
        const current = stateRef.current;
        const invoice = current.invoices.find((i) => i.id === invoiceId);
        if (!invoice) return { ok: false, message: 'Invoice not found.' };
        const jobPlanes = current.planes.filter((plane) => plane.jobId === invoice.jobId);
        const supersedeBlocker = invoiceSupersedeBlocker(invoice, jobPlanes);
        if (supersedeBlocker) return { ok: false, message: supersedeBlocker };

        const jobQuotes = current.quotes.filter((q) => q.jobId === invoice.jobId);
        const requested = quoteId ? jobQuotes.find((q) => q.id === quoteId) : null;
        if (quoteId && !requested) return { ok: false, message: 'That quote belongs to a different job.' };
        const quote = requested ?? currentInvoiceQuote(jobQuotes, jobPlanes);
        if (!quote) {
          return {
            ok: false,
            message:
              'No current quote describes this roof revision. Re-price a stale quote and issue it before drafting a replacement invoice.',
          };
        }
        const quoteBlocker = quoteReleaseBlocker(quote, jobPlanes);
        if (quoteBlocker) return { ok: false, message: quoteBlocker };

        commit((prev) => {
          const oldInvoice = prev.invoices.find((i) => i.id === invoiceId);
          const sourceQuote = prev.quotes.find((q) => q.id === quote.id);
          if (!oldInvoice || oldInvoice.status !== 'draft' || !sourceQuote) return prev;
          const replacement = buildDraftInvoice(prev, oldInvoice.jobId, sourceQuote);
          const superseded: Invoice = { ...oldInvoice, status: 'superseded', supersededByInvoiceId: replacement.id };
          const drafted = withActivity(
            prev,
            'invoice.drafted',
            'invoice',
            replacement.id,
            `${replacement.number} drafted to replace ${oldInvoice.number}.`,
          );
          return {
            ...prev,
            invoices: [replacement, ...prev.invoices.map((i) => (i.id === oldInvoice.id ? superseded : i))],
            activity: withActivity(
              { ...prev, activity: drafted },
              'invoice.superseded',
              'invoice',
              oldInvoice.id,
              `${oldInvoice.number} superseded by ${replacement.number} after the roof revision changed.`,
            ),
          };
        });
        return { ok: true };
      },

      issueInvoice: (invoiceId) => {
        const current = stateRef.current;
        const candidate = current.invoices.find((i) => i.id === invoiceId);
        if (!candidate) return { ok: false, message: 'Invoice not found.' };
        if (candidate.status !== 'draft') return { ok: false, message: `${candidate.number} has already been ${candidate.status}.` };
        const geometryBlocker = invoiceReleaseBlocker(
          candidate,
          current.planes.filter((plane) => plane.jobId === candidate.jobId),
        );
        if (geometryBlocker) return { ok: false, message: geometryBlocker };
        if (candidate.quoteId) {
          const quote = current.quotes.find((q) => q.id === candidate.quoteId);
          if (!quote) return { ok: false, message: 'The quote this invoice came from no longer exists.' };
          const blocker = quoteReleaseBlocker(quote, current.planes.filter((plane) => plane.jobId === candidate.jobId));
          if (blocker) return { ok: false, message: blocker };
        }
        const gst = decideGst(current.company);
        if (!gst.ok) return { ok: false, message: gst.message };
        const gstApplied = gst.applied;
        commit((prev) => {
          const invoice = prev.invoices.find((i) => i.id === invoiceId);
          if (!invoice || invoice.status !== 'draft') return prev;
          const totals = computeTotals(
            invoice.lines.map((line) => ({ qtyMicro: line.qtyMicro, unitPriceCents: line.unitPriceCents })),
            { gstRateBp: prev.company.gstRateBp, gstApplied },
          );
          const job = prev.jobs.find((j) => j.id === invoice.jobId);
          if (!job) return prev;
          const drafted: Invoice = {
            ...invoice,
            status: 'issued',
            totals: { subtotalCents: totals.subtotalCents, gstCents: totals.gstCents, totalCents: totals.totalCents },
            gstRegisteredSnapshot: prev.company.gstRegistered,
            gstRateBp: prev.company.gstRateBp,
            issuedAt: nowIso(),
            dueDate: new Date(Date.now() + 14 * 86400000).toISOString(),
            fingerprint: '',
            snapshot: null,
          };
          const snapshot = captureInvoiceSnapshot({
            invoice: drafted,
            job,
            customer: prev.customers.find((c) => c.id === job.customerId),
            company: prev.company,
            catalogueVerified: isCatalogueVerified(prev, job),
            catalogueRevision: catalogueRevisionFor(prev, job),
          });
          const issued: Invoice = { ...drafted, snapshot, fingerprint: snapshot.fingerprint };
          return {
            ...prev,
            invoices: prev.invoices.map((i) => (i.id === invoiceId ? issued : i)),
            jobs: prev.jobs.map((j) => (j.id === invoice.jobId ? { ...j, status: 'invoiced', updatedAt: nowIso() } : j)),
            activity: withActivity(prev, 'invoice.issued', 'invoice', invoiceId, `${invoice.number} issued and locked.`),
          };
        });
        return { ok: true };
      },

      voidInvoice: (invoiceId, reason) => {
        const current = stateRef.current;
        const invoice = current.invoices.find((i) => i.id === invoiceId);
        if (!invoice) return { ok: false, message: 'Invoice not found.' };
        if (reason.trim() === '') return { ok: false, message: 'A reason is required to void an invoice.' };
        const check = checkInvoiceVoid(invoice, current.allocations);
        if (!check.ok) return check;
        commit((prev) => ({
          ...prev,
          invoices: prev.invoices.map((i) =>
            i.id === invoiceId && i.status === 'issued' ? { ...i, status: 'voided', voidReason: reason } : i,
          ),
          activity: withActivity(prev, 'invoice.voided', 'invoice', invoiceId, reason),
        }));
        return { ok: true };
      },

      addPayment: (jobId, input, idempotencyKey) => {
        const current = stateRef.current;
        const existing = current.payments.find((p) => p.idempotencyKey === idempotencyKey);
        if (existing) return { ok: false, message: 'This payment was already recorded.' };
        const amountCheck = checkPaymentAmount(input.amountCents);
        if (!amountCheck.ok) return amountCheck;
        const fits = checkPaymentFitsInvoices(input.amountCents, {
          invoices: current.invoices.filter((invoice) => invoice.jobId === jobId),
          allocations: current.allocations,
          payments: current.payments.filter((payment) => payment.jobId === jobId),
        });
        if (!fits.ok) return fits;
        const payment: Payment = {
          id: uid(),
          jobId,
          amountCents: input.amountCents,
          receivedAt: normaliseTimestamp(input.receivedAt, nowIso()),
          method: input.method,
          reference: input.reference,
          idempotencyKey,
          createdAt: nowIso(),
        };
        commit((prev) => ({
          ...prev,
          payments: [payment, ...prev.payments],
          activity: withActivity(prev, 'payment.recorded', 'payment', payment.id, 'Payment recorded.'),
        }));
        return { ok: true };
      },

      allocatePayment: (paymentId, invoiceId, amountCents) => {
        const current = stateRef.current;
        const payment = current.payments.find((p) => p.id === paymentId);
        const invoice = current.invoices.find((i) => i.id === invoiceId);
        if (!payment || !invoice) return { ok: false, message: 'Payment or invoice not found.' };
        const check = checkAllocation({ payment, invoice, allocations: current.allocations, amountCents });
        if (!check.ok) return check;
        const allocation: Allocation = { id: uid(), paymentId, invoiceId, amountCents, createdAt: nowIso() };
        commit((prev) => {
          const fullyPaid =
            prev.allocations.filter((a) => a.invoiceId === invoiceId).reduce((s, a) => s + a.amountCents, 0) + amountCents >=
            invoice.totals.totalCents;
          return {
            ...prev,
            allocations: [allocation, ...prev.allocations],
            jobs: prev.jobs.map((j) => (j.id === invoice.jobId && fullyPaid ? { ...j, status: 'paid', updatedAt: nowIso() } : j)),
            activity: withActivity(prev, 'payment.allocated', 'payment', paymentId, `Allocated to ${invoice.number}.`),
          };
        });
        return { ok: true };
      },

      recordSnapshot: (snapshot) =>
        commit((prev) => {
          const recorded: CalcSnapshot = {
            ...stampCatalogueRevision(
              stampGeometryRevision(snapshot, prev.geometryRevisions),
              prev.jobs,
              prev.catalogue,
            ),
            id: uid(),
            createdAt: nowIso(),
          };
          const next: AppState = { ...prev, snapshots: [recorded, ...prev.snapshots].slice(0, 200) };
          const job = prev.jobs.find((candidate) => candidate.id === recorded.jobId);
          if (!job?.operatorApproved || !job.operatorApprovedSnapshotId) return next;
          const approved = prev.snapshots.find((candidate) => candidate.id === job.operatorApprovedSnapshotId);
          const sameNumbers =
            approved !== undefined &&
            approved.geometryRevisionId === recorded.geometryRevisionId &&
            approved.inputFingerprint === recorded.inputFingerprint &&
            approved.outputFingerprint === recorded.outputFingerprint;
          if (sameNumbers) {
            // An identical calculation is the same number on the same roof, so the approval
            // follows the newer record rather than being withdrawn over a duplicate.
            return {
              ...next,
              jobs: next.jobs.map((candidate) =>
                candidate.id === job.id ? { ...candidate, operatorApprovedSnapshotId: recorded.id } : candidate,
              ),
            };
          }
          return withdrawForGeometryChange(
            next,
            job.id,
            'Approval withdrawn: the roof was recalculated after it was approved. Approve the new calculation before release.',
          );
        }),

      stageAerialOutline: (staged) => {
        stagedAerial.current = staged;
      },

      takeStagedAerialOutline: (jobId) => {
        const staged = stagedAerial.current;
        if (!staged || staged.jobId !== jobId) return null;
        stagedAerial.current = null;
        return staged;
      },

      saveGeometryRevision: (jobId, input) => {
        let outcome: { ok: boolean; message?: string; revision?: GeometryRevision } = { ok: true };
        commit((prev) => {
          try {
            const revision = buildRevision({
              id: uid(),
              jobId,
              revision: nextRevisionNumber(prev.geometryRevisions, jobId),
              outline: input.outline,
              planes: input.planes,
              provenance: input.provenance,
              aiProposal: input.aiProposal,
              operatorEdits: input.operatorEdits,
              createdAt: nowIso(),
              featureOverrides: (input.featureOverrides ?? []) as Parameters<typeof buildRevision>[0]['featureOverrides'],
            });
            outcome = { ok: true, revision };
            return {
              ...prev,
              geometryRevisions: [...prev.geometryRevisions, revision],
              activity: withActivity(
                prev,
                'roof.geometry.drafted',
                'job',
                jobId,
                `Geometry revision ${revision.revision} saved: ${revision.readiness.state.toLowerCase()}.`,
              ),
            };
          } catch (error) {
            outcome = {
              ok: false,
              message: error instanceof Error ? error.message : 'The roof geometry could not be saved.',
            };
            return prev;
          }
        });
        return outcome;
      },

      acceptGeometryRevision: (revisionId) => {
        let outcome: { ok: boolean; message?: string } = { ok: true };
        commit((prev) => {
          const target = prev.geometryRevisions.find((revision) => revision.id === revisionId);
          if (!target) {
            outcome = { ok: false, message: 'That geometry revision is no longer part of this job.' };
            return prev;
          }
          try {
            const acceptance = acceptRevision(prev.geometryRevisions, revisionId, { now: nowIso(), makePlaneId: uid });
            if (acceptance.planes.length === 0) return prev;
            const accepted: AppState = {
              ...prev,
              geometryRevisions: acceptance.revisions,
              planes: [...prev.planes.filter((plane) => plane.jobId !== target.jobId), ...acceptance.planes],
              activity: withActivity(
                prev,
                'roof.geometry.accepted',
                'job',
                target.jobId,
                `Geometry revision ${target.revision} accepted: ${target.metrics.planeCount} plane${
                  target.metrics.planeCount === 1 ? '' : 's'
                }, ${formatAreaM2(target.metrics.slopeAreaMm2)} of roof.`,
              ),
            };
            // The approval named the revision it covered. A different revision is a different
            // roof, so the approval does not carry over.
            return prev.jobs.find((job) => job.id === target.jobId)?.operatorApprovedRevisionId === target.id
              ? accepted
              : withdrawForGeometryChange(
                  accepted,
                  target.jobId,
                  `Approval withdrawn: revision ${target.revision} became the accepted roof after it was approved.`,
                );
          } catch (error) {
            outcome = {
              ok: false,
              message:
                error instanceof GeometryRevisionError || error instanceof Error
                  ? error.message
                  : 'The roof geometry could not be accepted.',
            };
            return prev;
          }
        });
        return outcome;
      },

      deleteGeometryDraft: (revisionId) => {
        let outcome: { ok: boolean; message?: string } = { ok: true };
        commit((prev) => {
          const target = prev.geometryRevisions.find((revision) => revision.id === revisionId);
          if (!target) {
            outcome = { ok: false, message: 'That geometry revision is no longer part of this job.' };
            return prev;
          }
          // An accepted revision is the record the job was measured from; it is superseded, never deleted.
          if (target.state !== 'DRAFT') {
            outcome = { ok: false, message: 'Only a saved draft can be deleted. An accepted revision is kept as the record.' };
            return prev;
          }
          return { ...prev, geometryRevisions: prev.geometryRevisions.filter((revision) => revision.id !== revisionId) };
        });
        return outcome;
      },

      refreshConflicts,

      /**
       * Turns a refused roof revision into a new draft revision on top of the current one.
       *
       * The new revision is numbered after the latest revision the workspace holds, is built by
       * the same deterministic builder as any other revision (so its areas, edge lengths and
       * readiness are recalculated, not copied), and arrives as a DRAFT. Nothing is accepted,
       * nothing is approved, and the server's revision is left exactly as it is: the operator
       * compares the two and accepts one through the normal route.
       */
      reapplyConflict: (conflictId) => {
        const store = deviceStore.current;
        const conflict = readConflicts(store).find((candidate) => candidate.id === conflictId);
        if (!conflict) return { ok: false, message: 'That conflict is no longer held on this device.' };
        if (conflict.status === 'resolved') {
          return { ok: false, message: 'That conflict has already been resolved.' };
        }
        if (localProposalOf(conflict.payload).kind !== 'geometry-revision') {
          return {
            ok: false,
            message:
              'This change is not a roof revision, so it cannot be reapplied automatically. Keep it for review, or discard it and make the change again.',
          };
        }

        const row = conflict.payload.upserts.roof_geometry_revisions?.[0];
        let outcome: { ok: boolean; message?: string; revisionId?: string } = { ok: false };
        commit((prev) => {
          let source: GeometryRevision;
          try {
            source = TABLE_PLANS.geometryRevisions.fromRow(row as Record<string, unknown>) as GeometryRevision;
          } catch {
            outcome = { ok: false, message: 'The preserved revision could not be read back.' };
            return prev;
          }
          if (!prev.jobs.some((job) => job.id === source.jobId)) {
            outcome = { ok: false, message: 'That job is no longer part of this workspace.' };
            return prev;
          }
          try {
            const revision = buildRevision({
              id: uid(),
              jobId: source.jobId,
              revision: nextRevisionNumber(prev.geometryRevisions, source.jobId),
              outline: source.outline,
              planes: source.planes,
              provenance: {
                ...source.provenance,
                method: `${source.provenance.method} Reapplied from an offline change refused on ${conflict.detectedAt.slice(0, 10)}.`.trim(),
              },
              aiProposal: source.aiProposal,
              operatorEdits: source.operatorEdits,
              createdAt: nowIso(),
            });
            outcome = { ok: true, revisionId: revision.id };
            return {
              ...prev,
              geometryRevisions: [...prev.geometryRevisions, revision],
              activity: withActivity(
                prev,
                'roof.geometry.drafted',
                'job',
                revision.jobId,
                `Offline change reapplied as geometry revision ${revision.revision}; it needs accepting and approving as normal.`,
              ),
            };
          } catch (error) {
            outcome = {
              ok: false,
              message:
                error instanceof Error
                  ? `The preserved revision could not be rebuilt: ${error.message}`
                  : 'The preserved revision could not be rebuilt.',
            };
            return prev;
          }
        });

        if (outcome.ok) {
          setConflictList(
            resolveConflict(store, conflictId, 'reapplied', {
              revisionId: outcome.revisionId,
              note: 'Reapplied as a new draft revision.',
            }),
          );
        }
        return outcome;
      },

      /**
       * Rebuilds a refused draft against the job as it stands today and returns the difference.
       * Reading the current roof, specification, labour rate and GST is the whole point: the draft
       * was priced from data that has since moved. Nothing is written until `acceptRederive`.
       */
      rederiveConflict: (conflictId, strategy) => {
        const store = deviceStore.current;
        const conflict = readConflicts(store).find((candidate) => candidate.id === conflictId);
        if (!conflict) return { ok: false, message: 'That conflict is no longer held on this device.' };
        if (conflict.status === 'resolved') return { ok: false, message: 'That conflict has already been resolved.' };
        const proposal = commercialProposalOf(conflict.payload);
        if (!proposal) {
          return {
            ok: false,
            message: 'This change is not a draft estimate or draft quote, so there is nothing to re-derive.',
          };
        }
        const pricing = currentPricingFor(stateRef.current, proposal.jobId, proposal.marginBp);
        const after = rederiveProposal(proposal, pricing, strategy);
        return { ok: true, diff: diffProposals(proposal, after, pricing.blockers) };
      },

      /**
       * Writes the rebuilt draft as a new estimate revision. The refused proposal is never edited
       * and never re-issued: the new revision is a draft the operator still has to release through
       * the normal route, which is where approval, GST confirmation and duplicate checks live.
       */
      acceptRederive: (conflictId, strategy) => {
        const store = deviceStore.current;
        const conflict = readConflicts(store).find((candidate) => candidate.id === conflictId);
        if (!conflict) return { ok: false, message: 'That conflict is no longer held on this device.' };
        if (conflict.status === 'resolved') return { ok: false, message: 'That conflict has already been resolved.' };
        const proposal = commercialProposalOf(conflict.payload);
        if (!proposal) {
          return { ok: false, message: 'This change is not a draft estimate or draft quote, so it cannot be re-derived.' };
        }
        const pricing = currentPricingFor(stateRef.current, proposal.jobId, proposal.marginBp);
        const after = rederiveProposal(proposal, pricing, strategy);
        const diff = diffProposals(proposal, after, pricing.blockers);
        if (diff.blockers.length > 0) {
          return { ok: false, message: diff.blockers.join(' ') };
        }

        let estimate: Estimate | null = null;
        commit((prev) => {
          if (!prev.jobs.some((job) => job.id === proposal.jobId)) return prev;
          const saved = buildEstimate(prev, proposal.jobId, diff.after.lines, proposal.marginBp, diff.after.labourCents);
          estimate = saved;
          return {
            ...prev,
            estimates: [saved, ...prev.estimates],
            activity: withActivity(
              prev,
              'estimate.rederived',
              'estimate',
              saved.id,
              `${proposal.label} was refused by the database and re-derived from current data as estimate revision ${saved.revision}. It is a draft: nothing has been issued.`,
            ),
          };
        });
        if (!estimate) return { ok: false, message: 'That job is no longer part of this workspace.' };

        const savedEstimate: Estimate = estimate;
        setConflictList(
          resolveConflict(store, conflictId, 'rederived', {
            note: `Re-derived from current data as estimate revision ${savedEstimate.revision}.`,
          }),
        );
        return { ok: true, estimateId: savedEstimate.id };
      },

      discardConflict: (conflictId) => {
        const store = deviceStore.current;
        const conflict = readConflicts(store).find((candidate) => candidate.id === conflictId);
        if (!conflict) return { ok: false, message: 'That conflict is no longer held on this device.' };
        if (conflict.status === 'resolved') return { ok: false, message: 'That conflict has already been resolved.' };

        setConflictList(
          resolveConflict(store, conflictId, 'discarded', {
            note: 'Discarded by the operator; the database version stands.',
          }),
        );
        if (conflict.jobId && stateRef.current.jobs.some((job) => job.id === conflict.jobId)) {
          commit((prev) =>
            prev.jobs.some((job) => job.id === conflict.jobId)
              ? {
                  ...prev,
                  activity: withActivity(
                    prev,
                    'sync.conflict.discarded',
                    'job',
                    conflict.jobId as string,
                    `Offline change discarded after a conflict: ${conflict.reason}`,
                  ),
                }
              : prev,
          );
        }
        return { ok: true };
      },

      reviewConflict: (conflictId, note) => {
        const store = deviceStore.current;
        const conflict = readConflicts(store).find((candidate) => candidate.id === conflictId);
        if (!conflict) return { ok: false, message: 'That conflict is no longer held on this device.' };
        if (conflict.status === 'resolved') return { ok: false, message: 'That conflict has already been resolved.' };
        setConflictList(markReviewing(store, conflictId, note));
        return { ok: true };
      },

      restoreWorkspace: (backup) =>
        // Success is reported only once the write has been confirmed; the same write path
        // as any other change, so a refused or failed restore is rolled back.
        restoreRunner.current(backup),

      resetWorkspace: () => {
        if (isSupabaseConfigured) {
          setSync((current) => ({
            ...current,
            status: 'error',
            error:
              'Resetting is disabled for a shared workspace: issued documents, measurement evidence and payment history are kept permanently. Remove individual records instead.',
          }));
          return;
        }
        commit(() => createInitialState());
      },

      loadSampleJob: () =>
        commit((prev) => {
          const customerId = uid();
          const jobId = uid();
          const evidenceId = uid();
          const stamp = nowIso();
          // A gable: both planes fall away from the shared ridge line at x = run.
          const runMm = planRunMm(3600, 22_500_000);
          const planeOne = {
            id: uid(),
            jobId,
            ref: 'P1',
            xMm: 0,
            yMm: 0,
            widthMm: 6000,
            lengthMm: 3600,
            pitchMicrodeg: 22_500_000,
            fall: 'west' as const,
          };
          const planeTwo = {
            id: uid(),
            jobId,
            ref: 'P2',
            xMm: runMm,
            yMm: 0,
            widthMm: 6000,
            lengthMm: 3600,
            pitchMicrodeg: 22_500_000,
            fall: 'east' as const,
          };
          const measurements = [
            { plane: planeOne, kind: 'plane_width' as const, label: 'P1 eave width', valueMm: 6000 },
            { plane: planeOne, kind: 'plane_length' as const, label: 'P1 rafter length', valueMm: 3600 },
            { plane: planeTwo, kind: 'plane_width' as const, label: 'P2 eave width', valueMm: 6000 },
            { plane: planeTwo, kind: 'plane_length' as const, label: 'P2 rafter length', valueMm: 3600 },
          ].map(({ kind, label, valueMm }) => ({
            id: uid(),
            jobId,
            evidenceId,
            kind,
            label,
            valueMm,
            toleranceMm: 20,
            grade: 'ESTIMATE_GRADE' as const,
            isActive: true,
            createdAt: stamp,
          }));
          return {
            ...prev,
            customers: [
              {
                id: customerId,
                name: 'Sample Customer (SYNTHETIC)',
                contactName: 'Sample Contact',
                email: 'sample@example.invalid',
                phone: '0400 000 000',
                address: '1 Example Street, Bendigo VIC 3550',
                notes: 'SYNTHETIC demonstration record.',
                sourceType: 'SYNTHETIC',
                createdAt: stamp,
                updatedAt: stamp,
              },
              ...prev.customers,
            ],
            jobs: [
              {
                id: jobId,
                customerId,
                jobNumber: `J-${String(prev.jobs.length + 1).padStart(4, '0')}`,
                title: 'Sample gable roof (SYNTHETIC)',
                siteAddress: '1 Example Street, Bendigo VIC 3550',
                status: 'measured',
                notes: 'SYNTHETIC demonstration job. Not a real customer or roof.',
                sourceType: 'SYNTHETIC',
                profileId: defaultProfileId(prev),
                gutterOverhangMm: DEFAULT_GUTTER_OVERHANG_MM,
                colour: 'Monument (SYNTHETIC)',
                requiredBy: null,
                crsEpsg: 7855,
                operatorApproved: false,
                operatorApprovedAt: null,
                operatorApprovedFingerprint: null,
                operatorApprovedRevisionId: null,
                operatorApprovedSnapshotId: null,
                createdAt: stamp,
                updatedAt: stamp,
              },
              ...prev.jobs,
            ],
            planes: [...prev.planes, planeOne, planeTwo],
            evidence: [
              {
                id: evidenceId,
                jobId,
                sourceKind: 'manual',
                note: 'SYNTHETIC tape measurement entered for the demonstration job.',
                accuracyClaimMm: 50,
                accuracyBasis: 'operator_estimate',
                isVerified: false,
                createdAt: stamp,
              },
              ...prev.evidence,
            ],
            measurements: [
              ...measurements,
              ...prev.measurements,
            ],
            flashings: [
              ...prev.flashings,
              { id: uid(), jobId, kind: 'ridge', lengthMm: 12_000, source: 'ENTERED' },
              { id: uid(), jobId, kind: 'barge', lengthMm: 7_200, source: 'ENTERED' },
            ],
            activity: withActivity(prev, 'demo.loaded', 'job', jobId, 'Synthetic demonstration job created.'),
          };
        }),
    };
  }, [commit]);

  const value = useMemo(
    () => ({ state, actions, conflicts, sync: { ...sync, retry, dismissError } }),
    [state, actions, conflicts, sync, retry, dismissError],
  );
  return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>;
}

export function useStore(): StoreValue {
  const context = useContext(StoreContext);
  if (!context) throw new Error('useStore must be used inside AppStoreProvider');
  return context;
}
