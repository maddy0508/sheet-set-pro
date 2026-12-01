import { describe, expect, it, vi } from 'vitest';
import { createInitialState } from '@/data/seed';
import type { AppState } from '@/data/types';
import { createBackup } from './backup';
import { createRestoreRunner } from './restore';

const AT = '2026-11-30T00:00:00.000Z';

/** The state a shared workspace starts in: no records and no activity yet. */
function empty(): AppState {
  return {
    ...createInitialState(),
    company: { ...createInitialState().company, id: 'b1' },
    catalogue: [],
    activity: [],
  };
}

function populated(): AppState {
  const base = empty();
  return {
    ...base,
    customers: [
      {
        id: 'c1',
        name: 'Test Customer',
        contactName: '',
        email: '',
        phone: '',
        address: '',
        notes: '',
        sourceType: 'TEST',
        createdAt: AT,
        updatedAt: AT,
      },
    ],
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('the restore runner', () => {
  it('does not report success until the write has been confirmed', async () => {
    const write = deferred<{ ok: true } | { ok: false; message: string }>();
    const apply = vi.fn(() => write.promise);
    const restore = createRestoreRunner({ current: empty, mode: () => 'remote', ready: () => true, apply });

    let outcome: unknown = 'pending';
    void restore(createBackup(populated(), AT)).then((result) => {
      outcome = result;
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(outcome).toBe('pending');
    expect(apply).toHaveBeenCalledTimes(1);

    write.resolve({ ok: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(outcome).toEqual({ ok: true });
  });

  it('reports the failure the write gave, not success', async () => {
    const restore = createRestoreRunner({
      current: empty,
      mode: () => 'remote',
      ready: () => true,
      apply: async () => ({ ok: false, message: 'Saving the workspace (customers) was refused.' }),
    });
    await expect(restore(createBackup(populated(), AT))).resolves.toEqual({
      ok: false,
      message: 'Saving the workspace (customers) was refused.',
    });
  });

  it('does not write at all when the restore is refused', async () => {
    const apply = vi.fn(async () => ({ ok: true as const }));
    const restore = createRestoreRunner({ current: populated, mode: () => 'remote', ready: () => true, apply });

    const outcome = await restore(createBackup(populated(), AT));
    expect(outcome.ok).toBe(false);
    expect(apply).not.toHaveBeenCalled();
  });

  it('refuses a second restore while the first is still being written', async () => {
    const write = deferred<{ ok: true }>();
    const apply = vi.fn(() => write.promise);
    const restore = createRestoreRunner({ current: empty, mode: () => 'remote', ready: () => true, apply });

    const first = restore(createBackup(populated(), AT));
    const second = await restore(createBackup(populated(), AT));

    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.message).toMatch(/already running/);
    expect(apply).toHaveBeenCalledTimes(1);

    write.resolve({ ok: true });
    await expect(first).resolves.toEqual({ ok: true });
  });

  it('allows another restore once the first has finished', async () => {
    const apply = vi.fn(async () => ({ ok: true as const }));
    const restore = createRestoreRunner({ current: empty, mode: () => 'local', ready: () => true, apply });

    await expect(restore(createBackup(populated(), AT))).resolves.toEqual({ ok: true });
    await expect(restore(createBackup(populated(), AT))).resolves.toEqual({ ok: true });
    expect(apply).toHaveBeenCalledTimes(2);
  });

  it('hands the write the restored workspace, with the restore recorded in its log', async () => {
    const apply = vi.fn(async () => ({ ok: true as const }));
    const restore = createRestoreRunner({ current: empty, mode: () => 'local', ready: () => true, apply });

    await restore(createBackup(populated(), AT));

    const written = apply.mock.calls[0][0] as AppState;
    expect(written.customers.map((customer) => customer.id)).toEqual(['c1']);
    expect(written.company.id).toBe('b1');
    expect(written.activity[0].type).toBe('workspace.restored');
  });

  it('refuses while changes on this device have not reached the database', async () => {
    const apply = vi.fn(async () => ({ ok: true as const }));
    const restore = createRestoreRunner({
      current: empty,
      mode: () => 'remote',
      ready: () => true,
      pendingWork: () => ({ queued: 2, conflicts: 0 }),
      apply,
    });

    const outcome = await restore(createBackup(populated(), AT));
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.message).toMatch(/2 changes.*waiting/i);
    expect(apply).not.toHaveBeenCalled();
  });

  it('refuses while an unresolved conflict is held, because a restore would bury it', async () => {
    const apply = vi.fn(async () => ({ ok: true as const }));
    const restore = createRestoreRunner({
      current: empty,
      mode: () => 'remote',
      ready: () => true,
      pendingWork: () => ({ queued: 0, conflicts: 1 }),
      apply,
    });

    const outcome = await restore(createBackup(populated(), AT));
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.message).toMatch(/unresolved conflict/i);
    expect(apply).not.toHaveBeenCalled();
  });

  it('restores once nothing is waiting', async () => {
    const apply = vi.fn(async () => ({ ok: true as const }));
    const restore = createRestoreRunner({
      current: empty,
      mode: () => 'remote',
      ready: () => true,
      pendingWork: () => ({ queued: 0, conflicts: 0 }),
      apply,
    });

    await expect(restore(createBackup(populated(), AT))).resolves.toEqual({ ok: true });
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('refuses while the workspace is still loading, so nothing is judged against an empty one', async () => {
    const apply = vi.fn(async () => ({ ok: true as const }));
    const restore = createRestoreRunner({ current: empty, mode: () => 'remote', ready: () => false, apply });

    const outcome = await restore(createBackup(populated(), AT));
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.message).toMatch(/still loading/);
    expect(apply).not.toHaveBeenCalled();
  });
});
