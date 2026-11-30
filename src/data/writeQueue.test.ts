import { describe, expect, it, vi } from 'vitest';
import { createInitialState } from '@/data/seed';
import type { AppState } from './types';
import { createOptimisticCommit, createWriteQueue } from './writeQueue';

/** A promise whose settlement the test decides. */
function deferred() {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const state = (label: string): AppState => ({ ...createInitialState(), version: Number(label.replace(/\D/g, '')) || 0 });

describe('the write queue', () => {
  it('runs one write at a time, in the order they were made', async () => {
    const first = deferred();
    const started: string[] = [];
    const queue = createWriteQueue(async (_before, after) => {
      started.push(`start ${after.version}`);
      if (after.version === 1) await first.promise;
      started.push(`end ${after.version}`);
    });

    const one = queue.enqueue(state('s1'), state('s1'));
    const two = queue.enqueue(state('s1'), state('s2'));

    await Promise.resolve();
    expect(started).toEqual(['start 1']);

    first.resolve();
    await Promise.all([one, two]);
    expect(started).toEqual(['start 1', 'end 1', 'start 2', 'end 2']);
  });

  it('resolves each write with its own outcome', async () => {
    const queue = createWriteQueue(async (_before, after) => {
      if (after.version === 2) throw new Error('the database refused the save');
    });

    await expect(queue.enqueue(state('s1'), state('s1'))).resolves.toEqual({ ok: true });
    await expect(queue.enqueue(state('s1'), state('s2'))).resolves.toEqual({
      ok: false,
      message: 'the database refused the save',
    });
  });

  it('keeps going after a failure, so a later save is not lost', async () => {
    const written: number[] = [];
    const queue = createWriteQueue(async (_before, after) => {
      written.push(after.version);
      if (after.version === 1) throw new Error('refused');
    });

    const failed = queue.enqueue(state('s1'), state('s1'));
    const next = queue.enqueue(state('s1'), state('s2'));

    expect((await failed).ok).toBe(false);
    expect((await next).ok).toBe(true);
    expect(written).toEqual([1, 2]);
  });

  it('does not throw at a caller that ignores the result', async () => {
    const queue = createWriteQueue(async () => {
      throw new Error('refused');
    });
    expect(() => void queue.enqueue(state('s1'), state('s2'))).not.toThrow();
    await expect(queue.settled()).resolves.toBeUndefined();
  });

  it('reports when every queued write has settled', async () => {
    const gate = deferred();
    const write = vi.fn(async () => {
      await gate.promise;
    });
    const queue = createWriteQueue(write);

    void queue.enqueue(state('s1'), state('s2'));
    let settled = false;
    void queue.settled().then(() => {
      settled = true;
    });

    await Promise.resolve();
    expect(settled).toBe(false);
    gate.resolve();
    await queue.settled();
    expect(settled).toBe(true);
    expect(write).toHaveBeenCalledTimes(1);
  });
});

describe('the optimistic commit', () => {
  function harness(options: { remote?: boolean; fail?: string } = {}) {
    let presented = state('s1');
    let ticket = 0;
    const saved: string[] = [];
    const reloads: string[] = [];
    const writes: number[] = [];

    const commit = createOptimisticCommit({
      read: () => presented,
      present: (next) => {
        presented = next;
      },
      remote: () => options.remote ?? true,
      queue: createWriteQueue(async (_before, after) => {
        writes.push(after.version);
        if (options.fail) throw new Error(options.fail);
      }),
      nextTicket: () => (ticket += 1),
      isLatest: (current) => current === ticket,
      onSaving: () => saved.push('saving'),
      onSaved: () => saved.push('saved'),
      onFailed: (message) => saved.push(`failed: ${message}`),
      reload: () => reloads.push('reload'),
    });

    return {
      commit,
      presented: () => presented,
      saved,
      reloads,
      writes,
      advanceTicket: () => (ticket += 1),
    };
  }

  it('shows the change at once and confirms it when the write resolves', async () => {
    const test = harness();
    const write = test.commit(() => state('s2'));

    expect(test.presented().version).toBe(2);
    expect(test.saved).toEqual(['saving']);

    await expect(write).resolves.toEqual({ ok: true });
    expect(test.saved).toEqual(['saving', 'saved']);
  });

  it('puts the screen back and reports the failure when the write is refused', async () => {
    const test = harness({ fail: 'the database refused the save' });
    const write = test.commit(() => state('s2'));

    expect(test.presented().version).toBe(2);
    await expect(write).resolves.toEqual({ ok: false, message: 'the database refused the save' });

    expect(test.presented().version).toBe(1);
    expect(test.saved).toEqual(['saving', 'failed: the database refused the save']);
    expect(test.reloads).toEqual(['reload']);
  });

  it('does not roll back a newer change when an older write fails', async () => {
    const test = harness({ fail: 'refused' });
    const first = test.commit(() => state('s2'));
    // A later change moves the ticket on, as another save would.
    test.advanceTicket();
    test.commit(() => state('s3'));

    await first;
    expect(test.presented().version).toBe(3);
  });

  it('confirms without writing when the workspace is local', async () => {
    const test = harness({ remote: false });
    await expect(test.commit(() => state('s2'))).resolves.toEqual({ ok: true });
    expect(test.presented().version).toBe(2);
    expect(test.writes).toEqual([]);
  });

  it('does nothing when the change leaves the workspace as it was', async () => {
    const test = harness();
    await expect(test.commit((previous) => previous)).resolves.toEqual({ ok: true });
    expect(test.writes).toEqual([]);
    expect(test.saved).toEqual([]);
  });
});
