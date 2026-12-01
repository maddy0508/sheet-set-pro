// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AppStoreProvider } from '@/data/store';
import { createInitialState } from '@/data/seed';
import { readConflicts, recordConflict, unresolvedConflicts } from '@/data/conflicts';
import { browserStore } from '@/data/offline';
import { buildSavePayload } from '@/data/remote';
import { computeJob } from '@/lib/jobCalc';
import { applyMargin } from '@/domain/pricing';
import { degToMicro } from '@/domain/units';
import type { AppState, DocLine, Estimate, Job, Quote } from '@/data/types';
import { ConflictsPage } from './Conflicts';

/**
 * Recovering a refused draft through the screen the operator actually uses.
 *
 * The store-level rules are covered in `data/commercialConflict.test.tsx`. This drives the
 * Conflicts page: read the difference, cancel, accept, and the one case that must never offer a
 * rebuild at all — an issued document.
 */

const AT = '2026-11-30T09:00:00.000Z';
const STATE_KEY = 'sheet-set-pro.state.v1';
const PITCH = degToMicro(22.5);
const MARGIN = 2000;

const PLANES = [
  { ref: 'P1', xMm: 0, yMm: 0, widthMm: 8000, lengthMm: 2164, pitchMicrodeg: PITCH, fall: 'north' as const },
  { ref: 'P2', xMm: 0, yMm: 2000, widthMm: 8000, lengthMm: 2164, pitchMicrodeg: PITCH, fall: 'south' as const },
];

function job(overrides: Partial<Job> = {}): Job {
  return {
    id: 'job-1',
    jobNumber: 'JOB-0001',
    customerId: 'c1',
    title: 'Offline estimate roof',
    status: 'measured',
    profileId: 'cat-syn-1',
    siteAddress: '',
    notes: '',
    measureNotes: '',
    operatorApproved: false,
    operatorApprovedAt: null,
    operatorApprovedRevisionId: null,
    operatorApprovedSnapshotId: null,
    createdAt: AT,
    updatedAt: AT,
    ...overrides,
  };
}

/** Exactly what the job prices at now, using the same engine the commercial tab uses. */
function currentPricing(state: AppState, jobId: string): { lines: DocLine[]; labourCents: number } {
  const record = state.jobs.find((candidate) => candidate.id === jobId)!;
  const computation = computeJob({
    job: record,
    planes: state.planes.filter((plane) => plane.jobId === jobId),
    flashings: state.flashings.filter((flashing) => flashing.jobId === jobId),
    measurements: state.measurements.filter((measurement) => measurement.jobId === jobId),
    profile: state.catalogue.find((profile) => profile.id === record.profileId) ?? null,
  });
  const areaM2Micro = Math.round((computation.areaMm2 / 1_000_000) * 1_000_000);
  return {
    lines: computation.bom.lines.map((line) => ({
      key: line.key,
      description: line.description,
      qtyMicro: line.quantityMicro,
      unit: line.unit,
      unitPriceCents: applyMargin(line.unitPriceCents, MARGIN),
      isPlaceholder: line.isPlaceholder,
    })),
    labourCents: Math.round((areaM2Micro * state.company.labourRateCentsPerM2) / 1_000_000),
  };
}

/** A workspace with one measured roof and the draft this device already holds. */
function workspace(withRoof = true): { state: AppState; base: Estimate } {
  const planes = withRoof ? PLANES.map((plane) => ({ ...plane, id: `plane-${plane.ref}`, jobId: 'job-1' })) : [];
  const base = createInitialState();
  const state: AppState = {
    ...base,
    jobs: [job()],
    customers: [],
    planes,
    estimates: [],
    quotes: [],
    activity: [],
  };
  const priced = currentPricing(state, 'job-1');
  const subtotalCents = priced.lines.reduce(
    (sum, line) => sum + Math.round((line.qtyMicro * line.unitPriceCents) / 1_000_000),
    priced.labourCents,
  );
  const estimate: Estimate = {
    id: 'estimate-1',
    jobId: 'job-1',
    revision: 1,
    lines: priced.lines,
    labourCents: priced.labourCents,
    marginBp: MARGIN,
    totals: { subtotalCents, gstCents: 0, totalCents: subtotalCents },
    fingerprint: 'current-fingerprint',
    createdAt: AT,
    updatedAt: AT,
  };
  return { state: { ...state, estimates: [estimate] }, base: estimate };
}

/** The draft the second device held: the same structure, priced from a roof it thought was longer. */
function refusedDraft(base: Estimate, withRoof = true): Estimate {
  const inflated = base.lines.map((line) => ({ ...line, qtyMicro: Math.round(line.qtyMicro * 1.5) }));
  return {
    ...base,
    id: 'estimate-offline',
    jobId: withRoof ? 'job-1' : 'job-1',
    revision: base.revision + 1,
    lines: inflated,
    totals: { subtotalCents: 999_999, gstCents: 0, totalCents: 999_999 },
    fingerprint: 'offline-fingerprint',
    createdAt: AT,
    updatedAt: AT,
  };
}

function seedState(state: AppState) {
  window.localStorage.setItem(STATE_KEY, JSON.stringify(state));
}

function seedConflict(state: AppState, draft: Estimate | Quote, label = 'estimates') {
  const payload = buildSavePayload(state, { ...state, [label]: [draft, ...(state[label] as never[])] });
  if (!payload) throw new Error('the draft produced no payload');
  const record = recordConflict(
    browserStore(),
    {
      id: `queued-${label}-1`,
      queuedAt: AT,
      label,
      businessId: payload.businessId,
      business: payload.business,
      upserts: payload.upserts,
      deletes: payload.deletes,
    },
    {
      kind: 'stale',
      code: '40001',
      message: 'could not serialize access due to concurrent update',
      revisionNumbers: [],
      jobIds: ['job-1'],
    },
    AT,
  );
  return { record, payload };
}

function show() {
  return render(
    <MemoryRouter initialEntries={['/conflicts']}>
      <AppStoreProvider>
        <ConflictsPage />
      </AppStoreProvider>
    </MemoryRouter>,
  );
}

const savedEstimates = () =>
  (JSON.parse(window.localStorage.getItem(STATE_KEY) ?? '{}') as AppState).estimates.filter(
    (estimate) => estimate.jobId === 'job-1',
  );

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(cleanup);

describe('re-deriving a refused draft on the conflicts page', () => {
  it('shows the repriced draft with every difference before anything is written', () => {
    const { state, base } = workspace();
    seedState(state);
    seedConflict(state, refusedDraft(base));

    show();
    expect(screen.getByText(/Estimate revision 2/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /re-derive from current data/i }));

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/Re-derive this draft/)).toBeTruthy();
    expect(within(dialog).getAllByText(/Quantity changed/).length).toBeGreaterThan(0);
    // The draft recorded that no GST was charged, never a rate; a rate in Settings now is not a change.
    expect(within(dialog).queryByText(/GST treatment changed/)).toBeNull();
    expect(within(dialog).getByText(/Labour/)).toBeTruthy();
    expect(within(dialog).getByText(/Subtotal/)).toBeTruthy();
    expect(within(dialog).getByText(/Total/)).toBeTruthy();
    expect(within(dialog).getByText(/Accepting saves a draft only/i)).toBeTruthy();

    // Reading the difference writes nothing: one estimate on the device, conflict still open.
    expect(savedEstimates()).toHaveLength(1);
    expect(unresolvedConflicts(readConflicts(browserStore()))).toHaveLength(1);
  });

  it('leaves the refused work alone when the operator cancels', () => {
    const { state, base } = workspace();
    seedState(state);
    const { record } = seedConflict(state, refusedDraft(base));

    show();
    fireEvent.click(screen.getByRole('button', { name: /re-derive from current data/i }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /cancel/i }));

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(savedEstimates()).toHaveLength(1);
    const [held] = readConflicts(browserStore());
    expect(held.status).toBe('open');
    expect(held.payload.upserts.estimates[0].lines).toEqual(refusedDraft(base).lines);
    expect(held.id).toBe(record.id);
  });

  it('saves a new draft revision only when the operator accepts', () => {
    const { state, base } = workspace();
    seedState(state);
    const refused = refusedDraft(base);
    seedConflict(state, refused);

    show();
    fireEvent.click(screen.getByRole('button', { name: /re-derive from current data/i }));
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: /accept and save as a new draft/i }),
    );

    expect(screen.queryByRole('dialog')).toBeNull();
    const estimates = savedEstimates();
    expect(estimates).toHaveLength(2);
    const saved = estimates.find((estimate) => estimate.revision === 2)!;
    // Today's quantities, not the inflated ones the refused device held.
    expect(saved.lines.map((line) => [line.key, line.qtyMicro])).toEqual(
      currentPricing(state, 'job-1').lines.map((line) => [line.key, line.qtyMicro]),
    );

    // The refused draft is kept exactly as it was, and the decision is on the record.
    const [resolved] = readConflicts(browserStore());
    expect(resolved.status).toBe('resolved');
    expect(resolved.resolution).toBe('rederived');
    expect(resolved.payload.upserts.estimates[0].lines).toEqual(refused.lines);
    expect(screen.getByText(/Re-derived as a new draft/)).toBeTruthy();
  });

  it('cannot rebuild a draft for a job with no roof, and says why', () => {
    const { state, base } = workspace(false);
    seedState(state);
    seedConflict(state, refusedDraft(base, false));

    show();
    fireEvent.click(screen.getByRole('button', { name: /re-derive from current data/i }));

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/This draft cannot be rebuilt yet/i)).toBeTruthy();
    expect(within(dialog).getByText(/no roof planes/i)).toBeTruthy();
    const accept = within(dialog).getByRole('button', { name: /accept and save as a new draft/i }) as HTMLButtonElement;
    expect(accept.disabled).toBe(true);

    fireEvent.click(within(dialog).getByRole('button', { name: /cancel/i }));
    expect(savedEstimates()).toHaveLength(1);
    expect(unresolvedConflicts(readConflicts(browserStore()))).toHaveLength(1);
  });

  it('never offers to rebuild an issued quote', () => {
    const { state, base } = workspace();
    seedState(state);
    const issued: Quote = {
      id: 'quote-issued',
      jobId: 'job-1',
      estimateId: base.id,
      number: 'Q-0009',
      revision: 1,
      status: 'issued',
      lines: base.lines,
      totals: base.totals,
      gstApplied: false,
      gstRateBp: 0,
      issuedAt: '2026-11-30T08:00:00.000Z',
      validUntil: null,
      fingerprint: 'issued-fingerprint',
      geometryFingerprint: null,
      snapshot: null,
      createdAt: '2026-11-30T08:00:00.000Z',
    };
    seedConflict(state, issued, 'quotes');

    show();
    expect(screen.queryByRole('button', { name: /re-derive from current data/i })).toBeNull();
    expect(screen.getByRole('link', { name: /open the job/i })).toBeTruthy();

    const held = readConflicts(browserStore());
    expect(unresolvedConflicts(held)).toHaveLength(1);
    expect(JSON.parse(window.localStorage.getItem(STATE_KEY) ?? '{}').quotes ?? []).toHaveLength(0);
  });
});
