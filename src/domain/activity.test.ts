import { describe, expect, it } from 'vitest';
import { describeActivityType, jobTimeline } from '@/domain/activity';
import type { ActivityEvent } from '@/data/types';

function event(overrides: Partial<ActivityEvent> & { id: string }): ActivityEvent {
  return {
    at: '2026-11-01T00:00:00.000Z',
    type: 'job.updated',
    subjectType: 'job',
    subjectId: 'job-1',
    detail: 'detail',
    ...overrides,
  };
}

describe('job timeline', () => {
  it('keeps only the job’s own events', () => {
    const events = [
      event({ id: 'a', subjectId: 'job-1' }),
      event({ id: 'b', subjectId: 'job-2' }),
      event({ id: 'c', subjectType: 'customer', subjectId: 'job-1' }),
      event({ id: 'd', subjectType: 'invoice', subjectId: 'job-1' }),
    ];
    expect(jobTimeline(events, 'job-1').map((item) => item.id)).toEqual(['a']);
  });

  it('reads newest first regardless of the order the workspace holds them in', () => {
    const events = [
      event({ id: 'old', at: '2026-11-01T09:00:00.000Z' }),
      event({ id: 'new', at: '2026-11-03T09:00:00.000Z' }),
      event({ id: 'mid', at: '2026-11-02T09:00:00.000Z' }),
    ];
    expect(jobTimeline(events, 'job-1').map((item) => item.id)).toEqual(['new', 'mid', 'old']);
  });

  it('orders events recorded in the same millisecond by id, so the order never wobbles', () => {
    const at = '2026-11-01T09:00:00.000Z';
    const events = [event({ id: 'a', at }), event({ id: 'c', at }), event({ id: 'b', at })];
    expect(jobTimeline(events, 'job-1').map((item) => item.id)).toEqual(['c', 'b', 'a']);
    expect(jobTimeline([...events].reverse(), 'job-1').map((item) => item.id)).toEqual(['c', 'b', 'a']);
  });

  it('does not invent events for a job with none', () => {
    expect(jobTimeline([], 'job-1')).toEqual([]);
    expect(jobTimeline([event({ id: 'x', subjectId: 'job-9' })], 'job-1')).toEqual([]);
  });

  it('survives a timestamp that cannot be parsed instead of losing the event', () => {
    const events = [event({ id: 'broken', at: 'not a date' }), event({ id: 'good', at: '2026-11-02T00:00:00.000Z' })];
    expect(jobTimeline(events, 'job-1').map((item) => item.id)).toEqual(['good', 'broken']);
  });
});

describe('activity type labels', () => {
  it('names a recorded type in words', () => {
    expect(describeActivityType('job.created')).toBe('Job created');
    expect(describeActivityType('roof.geometry.accepted')).toBe('Roof geometry accepted');
    expect(describeActivityType('catalogue.verification.withdrawn')).toBe('Catalogue verification withdrawn');
  });

  it('makes an unrecognised type readable rather than showing its key', () => {
    expect(describeActivityType('roof.penetration.added')).toBe('Roof penetration added');
    expect(describeActivityType('')).toBe('Activity');
  });
});
