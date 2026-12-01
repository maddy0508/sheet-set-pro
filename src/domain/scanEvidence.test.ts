import { describe, expect, it } from 'vitest';
import {
  SCAN_LABELS,
  describeScanRecord,
  intakeScan,
  isOrderCapableScan,
  scanPlatformNotes,
  type ScanIntake,
} from '@/domain/scanEvidence';

const TODAY = '2026-11-28';

function scan(overrides: Partial<ScanIntake> = {}): ScanIntake {
  return {
    kind: 'lidar',
    scanner: 'Polycam on iPhone 15 Pro',
    capturedOn: '2026-11-27',
    declaredAccuracyMm: 15,
    controlReference: 'tape across the front eave, 12 480 mm',
    checkedAgainstControl: true,
    ...overrides,
  };
}

describe('a scan intake', () => {
  it('accepts a checked LiDAR scan and writes the record in full', () => {
    const result = intakeScan(scan(), TODAY);
    expect(result.ok).toBe(true);
    expect(result.evidence).not.toBeNull();
    expect(result.evidence!.isVerified).toBe(true);
    expect(result.evidence!.accuracyClaimMm).toBe(15);
    expect(result.evidence!.accuracyBasis).toBe('verified_by_test');
    expect(result.evidence!.note).toContain('LiDAR scan from Polycam on iPhone 15 Pro');
    expect(result.evidence!.note).toContain('taken 2026-11-27');
    expect(result.evidence!.note).toContain('±15 mm');
    expect(result.evidence!.note).toContain('checked against tape across the front eave');
    expect(result.evidence!.note).toContain('not uploaded');
  });

  it('keeps an unchecked scan at estimate grade and says so in the record', () => {
    const result = intakeScan(scan({ checkedAgainstControl: false, controlReference: '' }), TODAY);
    expect(result.ok).toBe(true);
    expect(result.evidence!.isVerified).toBe(false);
    expect(result.evidence!.accuracyBasis).toBe('operator_estimate');
    expect(result.evidence!.note).toContain('not checked against an independent dimension');
  });

  it('refuses to record a check with no dimension named', () => {
    const result = intakeScan(scan({ controlReference: '   ' }), TODAY);
    expect(result.ok).toBe(false);
    expect(result.issues.join(' ')).toMatch(/dimension the scan was checked against/);
    expect(result.evidence).toBeNull();
  });

  it('refuses an unnamed scanner', () => {
    expect(intakeScan(scan({ scanner: ' ' }), TODAY).issues.join(' ')).toMatch(/Name the app or device/);
  });

  it('refuses a scan dated in the future', () => {
    expect(intakeScan(scan({ capturedOn: '2026-12-01' }), TODAY).issues.join(' ')).toMatch(/in the future/);
  });

  it('refuses a date that does not exist', () => {
    expect(intakeScan(scan({ capturedOn: '2026-02-30' }), TODAY).issues.join(' ')).toMatch(/date the scan was taken/);
  });

  it('refuses nonsense accuracy, in both directions', () => {
    expect(intakeScan(scan({ declaredAccuracyMm: 0 }), TODAY).issues.join(' ')).toMatch(/positive/);
    expect(intakeScan(scan({ declaredAccuracyMm: -5 }), TODAY).issues.join(' ')).toMatch(/positive/);
    expect(intakeScan(scan({ declaredAccuracyMm: 5000 }), TODAY).issues.join(' ')).toMatch(/not a measurement/);
  });

  it('accepts a scan whose accuracy nobody stated, rather than inventing one', () => {
    const result = intakeScan(scan({ declaredAccuracyMm: null }), TODAY);
    expect(result.ok).toBe(true);
    expect(result.evidence!.accuracyClaimMm).toBeNull();
    expect(result.evidence!.note).toContain('accuracy not stated');
  });
});

describe('what a scan may support', () => {
  it('lets only LiDAR carry order grade, and only once checked', () => {
    expect(isOrderCapableScan('lidar')).toBe(true);
    expect(isOrderCapableScan('ar_depth')).toBe(false);
  });

  it('names both kinds for the operator', () => {
    expect(SCAN_LABELS.lidar).toBe('LiDAR scan');
    expect(SCAN_LABELS.ar_depth).toBe('AR depth capture');
  });

  it('states the platform reality instead of implying the app drives a sensor', () => {
    expect(scanPlatformNotes('lidar').join(' ')).toMatch(/native-only/);
    expect(scanPlatformNotes('ar_depth').join(' ')).toMatch(/not available on iOS/);
    expect(scanPlatformNotes('ar_depth').join(' ')).toMatch(/never for ordering/);
  });

  it('describes a record without overstating it', () => {
    expect(describeScanRecord({ sourceKind: 'lidar', isVerified: true, accuracyClaimMm: 15 })).toBe(
      'LiDAR · ±15 mm · checked against a control dimension',
    );
    expect(describeScanRecord({ sourceKind: 'lidar', isVerified: false, accuracyClaimMm: null })).toBe(
      'LiDAR · no declared accuracy · not checked, so estimate grade only',
    );
    expect(describeScanRecord({ sourceKind: 'ar_depth', isVerified: true, accuracyClaimMm: 40 })).toContain(
      'AR depth stays estimate grade',
    );
  });
});
