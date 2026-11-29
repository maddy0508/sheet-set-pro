import { describe, expect, it } from 'vitest';
import { describeImagery, imageryIssues, type ImageryRecord } from './imagery';

const NEARMAP: ImageryRecord = {
  source: 'aerial_provider',
  provider: 'Nearmap',
  capturedAt: '2026-10-14',
  licence: 'measurement_permitted',
  attribution: '© Nearmap Ltd, used under the 2026 survey subscription',
  reference: 'bendigo-2026-10-14.jpg',
};

describe('imagery provenance', () => {
  it('accepts a record that names the source, the date and a measurement licence', () => {
    const issues = imageryIssues(NEARMAP);
    expect(issues.blocking).toEqual([]);
    expect(issues.warnings).toEqual([]);
  });

  it('blocks geometry that has no imagery record at all', () => {
    const issues = imageryIssues(null);
    expect(issues.blocking.join(' ')).toMatch(/where the aerial imagery came from/i);
  });

  it('blocks an imagery licence that is not recorded', () => {
    const issues = imageryIssues({ ...NEARMAP, licence: 'unknown' });
    expect(issues.blocking.join(' ')).toMatch(/licen[cs]e is not recorded/i);
  });

  it('blocks a record that does not name who supplied the imagery', () => {
    const issues = imageryIssues({ ...NEARMAP, provider: '   ' });
    expect(issues.blocking.join(' ')).toMatch(/provider/i);
  });

  it('blocks a capture date that is not a date', () => {
    const issues = imageryIssues({ ...NEARMAP, capturedAt: 'last spring' });
    expect(issues.blocking.join(' ')).toMatch(/capture date/i);
  });

  it('warns, but does not block, on imagery licensed for reference only', () => {
    const issues = imageryIssues({ ...NEARMAP, licence: 'reference_only' });
    expect(issues.blocking).toEqual([]);
    expect(issues.warnings.join(' ')).toMatch(/reference only/i);
  });

  it('warns when the capture date is missing, because the age of the image is unknown', () => {
    const issues = imageryIssues({ ...NEARMAP, capturedAt: null });
    expect(issues.blocking).toEqual([]);
    expect(issues.warnings.join(' ')).toMatch(/capture date is not recorded/i);
  });

  it('warns when no attribution is recorded, because most licences require it', () => {
    const issues = imageryIssues({ ...NEARMAP, attribution: '' });
    expect(issues.warnings.join(' ')).toMatch(/attribution/i);
  });

  it('describes the imagery in one line for the operator and for printed work', () => {
    expect(describeImagery(NEARMAP)).toBe('Nearmap, captured 2026-10-14, licensed for measurement');
    expect(describeImagery({ ...NEARMAP, capturedAt: null })).toBe('Nearmap, capture date not recorded, licensed for measurement');
    expect(describeImagery({ ...NEARMAP, licence: 'reference_only' })).toBe('Nearmap, captured 2026-10-14, reference only');
    expect(describeImagery(null)).toBe('No imagery recorded');
  });
});
