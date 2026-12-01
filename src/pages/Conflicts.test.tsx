// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AppStoreProvider } from '@/data/store';
import { createInitialState } from '@/data/seed';
import { CONFLICTS_KEY } from '@/data/conflicts';
import type { AppState, Job } from '@/data/types';
import { ConflictsPage } from './Conflicts';

/**
 * The conflict surface has to show the operator both versions, the database's reason, and only
 * throw their work away when they confirm it.
 */

const AT = '2026-11-30T09:00:00.000Z';

const job: Job = {
  id: 'job-1',
  jobNumber: 'JOB-0001',
  customerId: 'c1',
  title: 'Two device roof',
  status: 'measured',
  profileId: null,
  siteAddress: '',
  notes: '',
  measureNotes: '',
  operatorApproved: false,
  operatorApprovedAt: null,
  operatorApprovedRevisionId: null,
  operatorApprovedSnapshotId: null,
  createdAt: AT,
  updatedAt: AT,
} as Job;

function seedState() {
  const state: AppState = { ...createInitialState(), jobs: [job], customers: [], activity: [] };
  window.localStorage.setItem('sheet-set-pro.state.v1', JSON.stringify(state));
}

function seedConflict() {
  window.localStorage.setItem(
    CONFLICTS_KEY,
    JSON.stringify([
      {
        id: 'conflict-1',
        detectedAt: AT,
        lastAttemptAt: AT,
        attempts: 2,
        status: 'open',
        kind: 'revision',
        reason: 'duplicate key value violates unique constraint "roof_geometry_revisions_business_id_job_id_revision_key"',
        code: '23505',
        businessId: 'biz-1',
        jobId: 'job-1',
        payload: {
          id: 'entry-1',
          queuedAt: AT,
          label: 'roof_geometry_revisions',
          businessId: 'biz-1',
          business: null,
          upserts: {
            roof_geometry_revisions: [
              { id: 'rev-offline', job_id: 'job-1', revision: 2, outline: [], planes: [], metrics: { slopeAreaMm2: 43_850_000, planeCount: 2 }, fingerprint: 'fp-offline' },
            ],
          },
          deletes: {},
        },
        local: {
          kind: 'geometry-revision',
          revision: 2,
          planeCount: 2,
          slopeAreaMm2: 43_850_000,
          fingerprint: 'fp-offline',
          outlinePoints: 4,
          tables: ['roof_geometry_revisions'],
          label: 'Geometry revision 2',
        },
        server: {
          readAt: AT,
          jobStatus: 'measured',
          acceptedRevisionId: 'rev-server',
          revisions: [
            {
              id: 'rev-server',
              revision: 2,
              state: 'ACCEPTED',
              fingerprint: 'fp-server',
              planeCount: 2,
              slopeAreaMm2: 43_900_000,
              createdAt: AT,
              acceptedAt: AT,
            },
          ],
        },
        resolution: null,
        resolvedAt: null,
        resolvedRevisionId: null,
        note: null,
      },
    ]),
  );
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

beforeEach(() => {
  window.localStorage.clear();
  seedState();
});

afterEach(cleanup);

describe('the conflicts page', () => {
  it('says nothing is wrong when nothing is held', () => {
    show();
    expect(screen.getByText(/no unresolved conflicts/i)).toBeTruthy();
  });

  it('shows both versions and the database’s own reason', () => {
    seedConflict();
    show();

    expect(screen.getByText(/JOB-0001 · Two device roof/)).toBeTruthy();
    expect(screen.getByText(/Revision conflict/)).toBeTruthy();
    expect(screen.getByText(/duplicate key value violates unique constraint/)).toBeTruthy();
    expect(screen.getByText(/Kept on this device/i)).toBeTruthy();
    expect(screen.getAllByText(/The database version/i).length).toBeGreaterThan(0);
    expect(screen.getByText(/43.85 m²/)).toBeTruthy();
    expect(screen.getByText(/43.90 m²/)).toBeTruthy();
  });

  it('asks before discarding the local change', () => {
    seedConflict();
    show();

    fireEvent.click(screen.getByRole('button', { name: /use the database version/i }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByText(/discards the change kept on this device/i)).toBeTruthy();

    // Cancelling leaves the work alone.
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText(/duplicate key value/)).toBeTruthy();
  });

  it('removes the conflict only when discarding is confirmed', () => {
    seedConflict();
    show();

    fireEvent.click(screen.getByRole('button', { name: /use the database version/i }));
    fireEvent.click(screen.getByRole('button', { name: /discard my change/i }));

    expect(screen.getByText(/no unresolved conflicts/i)).toBeTruthy();
    expect(screen.getByText(/Recently resolved/i)).toBeTruthy();
    const held = JSON.parse(window.localStorage.getItem(CONFLICTS_KEY) ?? '[]') as { status: string }[];
    expect(held[0].status).toBe('resolved');
  });
});
