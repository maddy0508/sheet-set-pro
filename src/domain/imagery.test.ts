import { describe, expect, it } from 'vitest';
import {
  describeImagery,
  imageryFromCapture,
  imageryIssues,
  isMeasurementPermitted,
  type ImageryRecord,
} from './imagery';

const PERMITTED: ImageryRecord = {
  source: 'aerial_provider',
  provider: 'Example Aerial Survey',
  capturedAt: '2026-11-02',
  licence: 'measurement_permitted',
  attribution: '© Example Aerial Survey',
  reference: 'capture-1.png',
};

describe('imagery provenance and licence', () => {
  it('refuses to measure from imagery nobody has recorded', () => {
    const issues = imageryIssues(null);
    expect(issues.blocking).toHaveLength(1);
    expect(issues.blocking[0]).toMatch(/record where the aerial imagery came from/i);
    expect(isMeasurementPermitted(null)).toBe(false);
  });

  it('refuses to measure from imagery whose licence is not recorded', () => {
    const issues = imageryIssues({ ...PERMITTED, licence: 'unknown' });
    expect(issues.blocking.join(' ')).toMatch(/licence is not recorded/i);
    expect(isMeasurementPermitted({ ...PERMITTED, licence: 'unknown' })).toBe(false);
  });

  it('refuses to measure from imagery whose provider is not named', () => {
    const issues = imageryIssues({ ...PERMITTED, provider: '   ' });
    expect(issues.blocking.join(' ')).toMatch(/name the provider/i);
    expect(isMeasurementPermitted({ ...PERMITTED, provider: '' })).toBe(false);
  });

  it('allows reference-only imagery to be traced, with a warning that dimensions need confirming', () => {
    const record: ImageryRecord = { ...PERMITTED, licence: 'reference_only' };
    const issues = imageryIssues(record);
    expect(issues.blocking).toEqual([]);
    expect(issues.warnings.join(' ')).toMatch(/reference only/i);
    expect(isMeasurementPermitted(record)).toBe(false);
  });

  it('accepts imagery licensed for measurement', () => {
    const issues = imageryIssues(PERMITTED);
    expect(issues.blocking).toEqual([]);
    expect(issues.warnings).toEqual([]);
    expect(isMeasurementPermitted(PERMITTED)).toBe(true);
  });

  it('warns about a missing capture date without inventing one', () => {
    const issues = imageryIssues({ ...PERMITTED, capturedAt: null });
    expect(issues.blocking).toEqual([]);
    expect(issues.warnings.join(' ')).toMatch(/capture date is not recorded/i);
    expect(describeImagery({ ...PERMITTED, capturedAt: null })).toMatch(/capture date not recorded/i);
  });

  it('rejects a capture date that is not a date', () => {
    const issues = imageryIssues({ ...PERMITTED, capturedAt: 'last winter' });
    expect(issues.blocking.join(' ')).toMatch(/not a date/i);
  });

  it('warns about a missing attribution rather than assuming the credit line', () => {
    const issues = imageryIssues({ ...PERMITTED, attribution: ' ' });
    expect(issues.blocking).toEqual([]);
    expect(issues.warnings.join(' ')).toMatch(/no attribution is recorded/i);
  });

  it('describes the licence in words that never overstate it', () => {
    expect(describeImagery({ ...PERMITTED, licence: 'unknown' })).toMatch(/licence not recorded/i);
    expect(describeImagery({ ...PERMITTED, licence: 'reference_only' })).toMatch(/reference only/i);
    expect(describeImagery({ ...PERMITTED, licence: 'measurement_permitted' })).toMatch(/licensed for measurement/i);
    expect(describeImagery(null)).toMatch(/no imagery recorded/i);
  });

  it('builds a record from a capture without claiming a licence the operator has not stated', () => {
    const record = imageryFromCapture(
      {
        provider: 'MapTiler',
        attribution: '© MapTiler © OpenStreetMap contributors',
        capturedAt: '2026-11-30T04:00:00.000Z',
        reference: 'map-capture-1',
      },
      'unknown',
    );
    expect(record.source).toBe('aerial_provider');
    expect(record.provider).toBe('MapTiler');
    expect(record.licence).toBe('unknown');
    expect(isMeasurementPermitted(record)).toBe(false);
    expect(imageryIssues(record).blocking.join(' ')).toMatch(/licence is not recorded/i);
  });
});
