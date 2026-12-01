import { describe, expect, it } from 'vitest';
import {
  COLOUR_MAX_LENGTH,
  colourIssue,
  daysUntil,
  formatJobDate,
  isIsoDate,
  normaliseColour,
  normaliseRequiredBy,
  requiredByIssue,
  requiredByState,
  todayIso,
} from '@/domain/jobDetails';

describe('colour', () => {
  it('treats blank as not recorded, which is a real state', () => {
    expect(normaliseColour('')).toBeNull();
    expect(normaliseColour('   ')).toBeNull();
    expect(normaliseColour(null)).toBeNull();
    expect(normaliseColour(undefined)).toBeNull();
  });

  it('collapses the spaces an operator types by accident', () => {
    expect(normaliseColour('  Monument   Matt ')).toBe('Monument Matt');
    expect(normaliseColour('Surfmist\u00a0\u00a0Satin')).toBe('Surfmist Satin');
  });

  it('keeps a colour it has never heard of, because colours are the customer’s choice', () => {
    expect(colourIssue('Dune')).toBeNull();
    expect(normaliseColour('Dune')).toBe('Dune');
  });

  it('refuses an unreasonably long entry', () => {
    expect(colourIssue('x'.repeat(COLOUR_MAX_LENGTH + 1))).toMatch(/characters/);
    expect(colourIssue('x'.repeat(COLOUR_MAX_LENGTH))).toBeNull();
  });

  it('refuses control characters that would corrupt a document', () => {
    expect(colourIssue('Monument\u0007')).toMatch(/cannot be stored/);
  });
});

describe('required-by date', () => {
  it('accepts a real calendar date', () => {
    expect(isIsoDate('2026-11-28')).toBe(true);
    expect(isIsoDate('2028-02-29')).toBe(true);
  });

  it('refuses a date that does not exist', () => {
    expect(isIsoDate('2026-02-30')).toBe(false);
    expect(isIsoDate('2026-13-01')).toBe(false);
    expect(isIsoDate('2027-02-29')).toBe(false);
    expect(isIsoDate('28/11/2026')).toBe(false);
    expect(isIsoDate('2026-1-8')).toBe(false);
  });

  it('treats an empty value as not recorded', () => {
    expect(normaliseRequiredBy('  ')).toBeNull();
    expect(requiredByIssue('')).toBeNull();
  });

  it('explains a date it cannot read', () => {
    expect(requiredByIssue('next tuesday')).toMatch(/YYYY-MM-DD/);
  });
});

describe('display', () => {
  it('formats a calendar date without shifting it into another day', () => {
    expect(formatJobDate('2026-11-28')).toBe('28 Nov 2026');
    expect(formatJobDate('2026-01-01')).toBe('1 Jan 2026');
    expect(formatJobDate('2026-12-31')).toBe('31 Dec 2026');
  });

  it('shows a dash when nothing is recorded', () => {
    expect(formatJobDate(null)).toBe('—');
    expect(formatJobDate('not a date')).toBe('—');
  });

  it('counts whole days between calendar dates', () => {
    expect(daysUntil('2026-11-28', '2026-11-28')).toBe(0);
    expect(daysUntil('2026-11-30', '2026-11-28')).toBe(2);
    expect(daysUntil('2026-11-27', '2026-11-28')).toBe(-1);
    // Across a daylight-saving change, which a calendar-date count must not notice.
    expect(daysUntil('2026-04-05', '2026-04-04')).toBe(1);
  });

  it('grades the date so the job can be flagged', () => {
    expect(requiredByState('2026-11-27', '2026-11-28')).toBe('overdue');
    expect(requiredByState('2026-11-28', '2026-11-28')).toBe('due-soon');
    expect(requiredByState('2026-12-05', '2026-11-28')).toBe('due-soon');
    expect(requiredByState('2026-12-06', '2026-11-28')).toBe('scheduled');
    expect(requiredByState(null, '2026-11-28')).toBeNull();
  });

  it('reads today from the local calendar, not from UTC', () => {
    const lateEvening = new Date(2026, 10, 28, 23, 30);
    expect(todayIso(lateEvening)).toBe('2026-11-28');
  });
});
