import { describeError, requireSupabase } from '@/lib/supabase';
import { COLLECTION_ORDER, TABLE_PLANS, companyFromRow, companyToRow, diffState } from './persistence';
import type { SavePayload } from './offline';
import type { ServerState, ServerRevision } from './conflicts';
import type { AppState } from './types';

type Row = Record<string, unknown>;

export type WorkspaceStatus = {
  businessId: string;
  displayName: string;
  claimed: boolean;
  isMember: boolean;
};

const fail = (context: string, error: unknown): never => {
  throw new Error(`${context}: ${describeError(error)}`);
};

/** What a signed-in user is allowed to know before they belong to a workspace. */
export async function fetchWorkspaceStatus(): Promise<WorkspaceStatus | null> {
  const client = requireSupabase();
  const { data, error } = await client.rpc('workspace_status');
  if (error) return fail('Reading the workspace', error);
  const row = Array.isArray(data) ? (data[0] as Row | undefined) : (data as Row | null);
  if (!row) return null;
  return {
    businessId: String(row.business_id),
    displayName: String(row.display_name ?? ''),
    claimed: row.claimed === true,
    isMember: row.is_member === true,
  };
}

/** The first signed-in user takes ownership of a workspace that has no owner yet. */
export async function claimWorkspace(businessId: string): Promise<boolean> {
  const client = requireSupabase();
  const { data, error } = await client.rpc('claim_workspace', { p_business_id: businessId });
  if (error) return fail('Claiming the workspace', error);
  return data === true;
}

export async function signIn(email: string, password: string): Promise<void> {
  const client = requireSupabase();
  const { error } = await client.auth.signInWithPassword({ email, password });
  if (error) return fail('Signing in', error);
}

export async function signOut(): Promise<void> {
  const client = requireSupabase();
  const { error } = await client.auth.signOut();
  if (error) return fail('Signing out', error);
}

export async function loadWorkspace(): Promise<AppState> {
  const client = requireSupabase();

  const business = await client.from('businesses').select('*').limit(1).maybeSingle();
  if (business.error) return fail('Reading the business record', business.error);
  if (!business.data) {
    throw new Error(
      'No workspace exists yet. Apply the migrations in supabase/migrations to this project, then reload.',
    );
  }

  const company = companyFromRow(business.data as Row);

  const loaded = await Promise.all(
    COLLECTION_ORDER.map(async (collection) => {
      const plan = TABLE_PLANS[collection];
      const fromRow = plan.fromRow as (row: Row) => unknown;
      let query = client
        .from(plan.table)
        .select('*')
        .order(plan.orderBy.column, { ascending: plan.orderBy.ascending });
      if (collection === 'activity') query = query.limit(500);
      const { data, error } = await query;
      if (error) return fail(`Reading ${plan.table}`, error);
      return { collection, entities: (data ?? []).map((row) => fromRow(row as Row)) };
    }),
  );

  const state = {
    version: 1,
    company,
    customers: [],
    jobs: [],
    planes: [],
    flashings: [],
    evidence: [],
    measurements: [],
    catalogue: [],
    catalogueRevisions: [],
    estimates: [],
    quotes: [],
    invoices: [],
    payments: [],
    allocations: [],
    snapshots: [],
    geometryRevisions: [],
    activity: [],
  } as AppState;

  for (const { collection, entities } of loaded) {
    (state[collection] as unknown[]) = entities;
  }

  return state;
}

/**
 * Writes only what changed, in one database transaction.
 *
 * Every part of a save travels in a single RPC, so a refusal anywhere leaves the database
 * exactly as it was: the operator never ends up with a job status that describes a quote
 * the database would not store. Callers await this before telling the operator the change
 * was saved; a rejection here is a real failure, never something to swallow.
 */
export async function persistStateChange(previous: AppState, next: AppState): Promise<void> {
  const payload = buildSavePayload(previous, next);
  if (!payload) return;
  await sendSavePayload(payload);
}

/**
 * Turns two states into the payload the database function expects, or null when
 * nothing changed. The same payload is what the offline queue stores and replays.
 */
export function buildSavePayload(previous: AppState, next: AppState): SavePayload | null {
  const businessId = next.company.id;
  const businessChanged = JSON.stringify(previous.company) !== JSON.stringify(next.company);
  const changes = diffState(previous, next, businessId);

  const upserts: Record<string, Row[]> = {};
  const deletes: Record<string, string[]> = {};

  for (const change of changes) {
    if (change.upserts.length > 0) upserts[change.table] = change.upserts;
    if (change.deletes.length > 0) deletes[change.table] = change.deletes;
  }

  if (!businessChanged && Object.keys(upserts).length === 0 && Object.keys(deletes).length === 0) return null;

  return {
    businessId,
    business: businessChanged ? companyToRow(next.company) : null,
    upserts,
    deletes,
  };
}

/**
 * A refused save, with the database's SQLSTATE kept.
 *
 * The message alone cannot tell a lost connection from a revision the server already holds; the
 * classification that decides whether to retry, keep or drop a change needs the code.
 */
export class SaveRequestError extends Error {
  readonly code: string | null;
  readonly details: string | null;
  readonly hint: string | null;
  readonly tables: string[];

  constructor(message: string, error: unknown, tables: string[]) {
    super(message);
    this.name = 'SaveRequestError';
    const record = (error ?? {}) as { code?: unknown; details?: unknown; hint?: unknown };
    this.code = typeof record.code === 'string' ? record.code : null;
    this.details = typeof record.details === 'string' ? record.details : null;
    this.hint = typeof record.hint === 'string' ? record.hint : null;
    this.tables = tables;
  }
}

export async function sendSavePayload(payload: SavePayload): Promise<void> {
  const client = requireSupabase();
  const { error } = await client.rpc('save_workspace', {
    p_business_id: payload.businessId,
    p_business: payload.business,
    p_upserts: payload.upserts,
    p_deletes: payload.deletes,
  });

  if (error) {
    // Name the parts of the save so a refusal points at the records it was writing;
    // the database's own message says why.
    const scope = [
      ...(payload.business ? ['business settings'] : []),
      ...Object.keys(payload.upserts),
      ...Object.keys(payload.deletes),
    ];
    throw new SaveRequestError(`Saving the workspace (${scope.join(', ')}): ${describeError(error)}`, error, scope);
  }
}

/**
 * What the database holds for one job's roof right now.
 *
 * Read when a refused change is kept, so the operator can compare the two versions even if the
 * server's roof changes again afterwards: the snapshot travels with the conflict record.
 */
export async function readJobServerState(jobId: string): Promise<ServerState> {
  const client = requireSupabase();

  const job = await client
    .from('jobs')
    .select('id, status, operator_approved_revision_id')
    .eq('id', jobId)
    .maybeSingle();
  if (job.error) return fail('Reading the job', job.error);

  const revisions = await client
    .from('roof_geometry_revisions')
    .select('id, revision, state, fingerprint, metrics, created_at, accepted_at')
    .eq('job_id', jobId)
    .order('revision', { ascending: false })
    .limit(20);
  if (revisions.error) return fail('Reading the roof revisions', revisions.error);

  const rows = (revisions.data ?? []) as Record<string, unknown>[];
  const summary: ServerRevision[] = rows.map((row) => {
    const metrics = (row.metrics ?? {}) as { planeCount?: unknown; slopeAreaMm2?: unknown };
    return {
      id: String(row.id),
      revision: Number(row.revision),
      state: String(row.state) as ServerRevision['state'],
      fingerprint: String(row.fingerprint ?? ''),
      planeCount: typeof metrics.planeCount === 'number' ? metrics.planeCount : null,
      slopeAreaMm2: typeof metrics.slopeAreaMm2 === 'number' ? metrics.slopeAreaMm2 : null,
      createdAt: String(row.created_at ?? ''),
      acceptedAt: typeof row.accepted_at === 'string' ? row.accepted_at : null,
    };
  });

  const jobRow = (job.data ?? {}) as Record<string, unknown>;
  return {
    readAt: new Date().toISOString(),
    jobStatus: typeof jobRow.status === 'string' ? jobRow.status : null,
    acceptedRevisionId:
      typeof jobRow.operator_approved_revision_id === 'string' ? jobRow.operator_approved_revision_id : null,
    revisions: summary,
  };
}
