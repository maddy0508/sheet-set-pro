// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { AppStoreProvider, useStore } from '@/data/store';
import { computeJob } from '@/lib/jobCalc';
import { applyMargin } from '@/domain/pricing';
import { degToMicro } from '@/domain/units';
import type { AppState, DocLine, Estimate, Quote } from '@/data/types';
import { buildSavePayload } from './remote';
import { browserStore, type SavePayload } from './offline';
import { readConflicts, recordConflict, unresolvedConflicts, writeConflicts, type QueuedConflict } from './conflicts';

/**
 * Recovering commercial drafts, through the real store.
 *
 * A second device priced a draft offline and the database refused it. The draft must stay on the
 * device, the operator must be able to price it again against the job as it stands, and only an
 * explicit acceptance may write a new revision — which is a draft, never an issued document.
 */

const wrapper = ({ children }: { children: ReactNode }) => <AppStoreProvider>{children}</AppStoreProvider>;

const PITCH = degToMicro(22.5);

/** Two 8 m planes meeting at a ridge on a 4 m run: the ordinary gable. */
const PLANES = [
  { ref: 'P1', xMm: 0, yMm: 0, widthMm: 8000, lengthMm: 2164, pitchMicrodeg: PITCH, fall: 'north' as const },
  { ref: 'P2', xMm: 0, yMm: 2000, widthMm: 8000, lengthMm: 2164, pitchMicrodeg: PITCH, fall: 'south' as const },
];

const MARGIN = 2000;

function setup() {
  const { result } = renderHook(() => useStore(), { wrapper });
  const actions = () => result.current.actions;
  const state = () => result.current.state;
  const run = <T,>(work: () => T): T => {
    let outcome!: T;
    act(() => {
      outcome = work();
    });
    return outcome;
  };

  let jobId = '';
  let estimateId = '';
  run(() => {
    const customer = actions().saveCustomer({ name: 'Commercial Conflict Customer', email: 'cc@example.test' });
    jobId = actions().saveJob({ customerId: customer.id, title: 'Offline estimate roof' }).id;
    for (const plane of PLANES) actions().addPlane(jobId, plane);
  });
  // The job and its planes are only visible on the next render, so the first estimate is priced
  // in its own act block, exactly as the commercial tab would.
  run(() => {
    const { lines, labourCents } = currentPricing(state(), jobId);
    estimateId = actions().saveEstimate(jobId, lines, MARGIN, labourCents).id;
  });

  return { result, actions, state, run, jobId: () => jobId, estimateId: () => estimateId };
}

/** Exactly what the job prices at now, using the same engine the commercial tab uses. */
function currentPricing(state: AppState, jobId: string): { lines: DocLine[]; labourCents: number } {
  const job = state.jobs.find((candidate) => candidate.id === jobId)!;
  const computation = computeJob({
    job,
    planes: state.planes.filter((plane) => plane.jobId === jobId),
    flashings: state.flashings.filter((flashing) => flashing.jobId === jobId),
    measurements: state.measurements.filter((measurement) => measurement.jobId === jobId),
    profile: state.catalogue.find((profile) => profile.id === job.profileId) ?? null,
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

/** The draft the second device held: the same structure, priced from a roof it thought was longer. */
function offlineEstimate(state: AppState, jobId: string): Estimate {
  const base = state.estimates.find((estimate) => estimate.jobId === jobId)!;
  const inflated = base.lines.map((line) => ({ ...line, qtyMicro: Math.round(line.qtyMicro * 1.5) }));
  return {
    ...base,
    id: 'estimate-offline',
    revision: base.revision + 1,
    lines: inflated,
    totals: { subtotalCents: 999_999, gstCents: 0, totalCents: 999_999 },
    fingerprint: 'offline-fingerprint',
    createdAt: '2026-11-30T09:00:00.000Z',
    updatedAt: '2026-11-30T09:00:00.000Z',
  };
}

function payloadFor(state: AppState, estimate: Estimate): SavePayload {
  const payload = buildSavePayload(state, { ...state, estimates: [estimate, ...state.estimates] });
  if (!payload) throw new Error('the draft produced no payload');
  return payload;
}

function seedConflict(payload: SavePayload, jobId: string, label = 'estimates'): QueuedConflict {
  const record = recordConflict(
    browserStore(),
    {
      id: `queued-${label}-1`,
      queuedAt: '2026-11-30T09:00:00.000Z',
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
      jobIds: [jobId],
    },
    '2026-11-30T09:00:00.000Z',
  );
  writeConflicts(browserStore(), [record]);
  return record;
}

beforeEach(() => {
  window.localStorage.clear();
});

describe('recovering a refused draft estimate', () => {
  it('shows the difference against the current job and saves a new revision only when accepted', () => {
    const { actions, state, run, jobId } = setup();

    const conflict = seedConflict(payloadFor(state(), offlineEstimate(state(), jobId())), jobId());
    run(() => actions().refreshConflicts());

    const preview = run(() => actions().rederiveConflict(conflict.id, 'current-prices'));
    expect(preview.ok).toBe(true);
    const diff = preview.diff!;
    expect(diff.before.label).toMatch(/Estimate revision 2/);
    expect(diff.lines.some((line) => line.status === 'quantity')).toBe(true);
    expect(diff.changed).toBe(true);

    // Reading the difference writes nothing at all.
    expect(state().estimates.filter((estimate) => estimate.jobId === jobId())).toHaveLength(1);
    expect(unresolvedConflicts(readConflicts(browserStore()))).toHaveLength(1);

    const accepted = run(() => actions().acceptRederive(conflict.id, 'current-prices'));
    expect(accepted.ok).toBe(true);

    const estimates = state().estimates.filter((estimate) => estimate.jobId === jobId());
    expect(estimates).toHaveLength(2);
    const saved = estimates.find((estimate) => estimate.id === accepted.estimateId)!;
    expect(saved.revision).toBe(2);
    // The saved draft carries today's quantities, not the inflated ones the refused device held.
    const current = currentPricing(state(), jobId());
    expect(saved.lines.map((line) => [line.key, line.qtyMicro])).toEqual(
      current.lines.map((line) => [line.key, line.qtyMicro]),
    );
    expect(saved.labourCents).toBe(current.labourCents);

    // The refused work is closed but kept, with the decision recorded.
    const [record] = readConflicts(browserStore());
    expect(record.status).toBe('resolved');
    expect(record.resolution).toBe('rederived');
    expect(record.payload.upserts.estimates[0].lines).toEqual(offlineEstimate(state(), jobId()).lines);
    expect(state().activity[0].detail).toMatch(/re-derived from current data/i);
  });

  it('prices the rebuilt draft with the GST setting that applies now', () => {
    const { actions, state, run, jobId } = setup();
    const conflict = seedConflict(payloadFor(state(), offlineEstimate(state(), jobId())), jobId());
    run(() => actions().refreshConflicts());

    run(() =>
      actions().updateCompany({ gstRegistered: true, gstRateBp: 1000, gstRateConfirmed: true }),
    );

    const preview = run(() => actions().rederiveConflict(conflict.id, 'current-prices'));
    expect(preview.diff!.gst).toMatchObject({ afterApplied: true, afterRateBp: 1000, changed: true });
    expect(preview.diff!.totals.after.gstCents).toBeGreaterThan(0);

    const accepted = run(() => actions().acceptRederive(conflict.id, 'current-prices'));
    const saved = state().estimates.find((estimate) => estimate.id === accepted.estimateId)!;
    expect(saved.totals.gstCents).toBe(preview.diff!.totals.after.gstCents);
  });

  it('refuses to rebuild a draft for a job that has no roof, and keeps the work', () => {
    const { actions, state, run } = setup();
    let bareJobId = '';
    run(() => {
      const customer = actions().saveCustomer({ name: 'Bare Job Customer', email: 'bare@example.test' });
      bareJobId = actions().saveJob({ customerId: customer.id, title: 'No roof yet' }).id;
    });

    const estimate: Estimate = {
      ...state().estimates[0],
      id: 'estimate-bare',
      jobId: bareJobId,
      revision: 1,
    };
    const payload = buildSavePayload(state(), { ...state(), estimates: [estimate, ...state().estimates] })!;
    const conflict = seedConflict(payload, bareJobId);
    run(() => actions().refreshConflicts());

    const preview = run(() => actions().rederiveConflict(conflict.id, 'current-prices'));
    expect(preview.ok).toBe(true);
    expect(preview.diff!.blockers[0]).toMatch(/no roof planes/i);

    const accepted = run(() => actions().acceptRederive(conflict.id, 'current-prices'));
    expect(accepted.ok).toBe(false);
    expect(accepted.message).toMatch(/no roof planes/i);
    expect(unresolvedConflicts(readConflicts(browserStore()))).toHaveLength(1);
  });

  it('never rebuilds an issued quote, an invoice or a payment', () => {
    const { actions, state, run, jobId } = setup();
    const issued: Quote = {
      id: 'quote-issued',
      jobId: jobId(),
      estimateId: state().estimates[0].id,
      number: 'Q-0009',
      revision: 1,
      status: 'issued',
      lines: state().estimates[0].lines,
      totals: state().estimates[0].totals,
      gstApplied: false,
      gstRateBp: 0,
      issuedAt: '2026-11-30T08:00:00.000Z',
      validUntil: null,
      fingerprint: 'issued-fingerprint',
      geometryFingerprint: null,
      snapshot: null,
      createdAt: '2026-11-30T08:00:00.000Z',
    };
    const payload = buildSavePayload(state(), { ...state(), quotes: [issued, ...state().quotes] })!;
    const conflict = seedConflict(payload, jobId(), 'quotes');
    run(() => actions().refreshConflicts());

    expect(conflict.local.kind).not.toBe('commercial-draft');
    const preview = run(() => actions().rederiveConflict(conflict.id, 'current-prices'));
    expect(preview.ok).toBe(false);
    expect(preview.message).toMatch(/not a draft estimate or draft quote/i);

    const accepted = run(() => actions().acceptRederive(conflict.id, 'current-prices'));
    expect(accepted.ok).toBe(false);
    expect(state().estimates.filter((estimate) => estimate.jobId === jobId())).toHaveLength(1);
    expect(unresolvedConflicts(readConflicts(browserStore()))).toHaveLength(1);
  });

  it('refuses a second acceptance of the same conflict', () => {
    const { actions, state, run, jobId } = setup();
    const conflict = seedConflict(payloadFor(state(), offlineEstimate(state(), jobId())), jobId());
    run(() => actions().refreshConflicts());

    expect(run(() => actions().acceptRederive(conflict.id, 'current-prices')).ok).toBe(true);
    const second = run(() => actions().acceptRederive(conflict.id, 'current-prices'));
    expect(second.ok).toBe(false);
    expect(second.message).toMatch(/already been resolved/i);
    expect(state().estimates.filter((estimate) => estimate.jobId === jobId())).toHaveLength(2);
  });
});
