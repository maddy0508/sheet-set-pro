import { isIsoDate, todayIso } from '@/domain/jobDetails';

/**
 * LiDAR and AR-depth scans, recorded as evidence.
 *
 * What a web app can and cannot do here is worth being blunt about. iOS LiDAR and ARKit are
 * native-only: Safari exposes no depth or mesh API, so this app cannot drive the sensor. It
 * consumes what a scanning app produced. Browser AR depth exists as WebXR depth sensing, is
 * experimental, and is not available on iOS at all.
 *
 * What this app does control is the part that decides whether a scan can be trusted: whether an
 * operator checked it against a dimension measured independently. A scan that has not been
 * checked is a picture of a roof; a scan checked against a taped dimension is a measurement
 * someone stands behind. Only the second can carry a job towards order grade, and only for a
 * LiDAR scan — consumer AR depth is too coarse to order sheet metal from.
 *
 * The scan file itself stays on the device. Nothing here uploads it, and nothing pretends to
 * have read it: the record is what the operator states, in their words, with the figures they
 * declared.
 */

export type ScanKind = 'lidar' | 'ar_depth';

export type ScanIntake = {
  kind: ScanKind;
  /** The app or device that produced the scan, as the operator writes it. */
  scanner: string;
  /** The calendar date the scan was taken. */
  capturedOn: string;
  /** The accuracy the scanning app or the operator claims, in millimetres. */
  declaredAccuracyMm: number | null;
  /** The dimension the scan was checked against, named by the operator. */
  controlReference: string;
  /** True only when that check was actually made. */
  checkedAgainstControl: boolean;
};

export type ScanIntakeResult = {
  ok: boolean;
  issues: string[];
  /** What the evidence record should hold, when the intake is acceptable. */
  evidence: {
    note: string;
    accuracyClaimMm: number | null;
    accuracyBasis: 'unknown' | 'operator_estimate' | 'manufacturer_spec' | 'verified_by_test';
    isVerified: boolean;
  } | null;
};

export const SCAN_LABELS: Record<ScanKind, string> = {
  lidar: 'LiDAR scan',
  ar_depth: 'AR depth capture',
};

/** True when a scan of this kind, once checked, may support an order-grade measurement. */
export function isOrderCapableScan(kind: ScanKind): boolean {
  return kind === 'lidar';
}

export function scanPlatformNotes(kind: ScanKind): string[] {
  if (kind === 'lidar') {
    return [
      'iOS LiDAR and ARKit are native-only, so this app cannot drive the sensor. Record the scan your scanning app produced.',
      'The scan file stays on the device. Only this record is saved to the job.',
      'Check the scan against one dimension you measured by hand. Until that check is made, the scan is a picture of the roof, not a measurement.',
    ];
  }
  return [
    'Browser AR depth is experimental (WebXR depth sensing) and is not available on iOS.',
    'Consumer AR depth is coarse. It is useful for a rough check, never for ordering sheet metal.',
    'Record the capture your app produced; the file stays on the device and only this record is saved.',
  ];
}

const MAX_DECLARED_ACCURACY_MM = 1000;

/**
 * Validates what the operator typed and turns it into an evidence record. The note is written
 * out in full rather than assembled from fragments later, so the record still reads correctly
 * years after the fields that produced it are gone.
 */
export function intakeScan(input: ScanIntake, today: string = todayIso()): ScanIntakeResult {
  const issues: string[] = [];
  const scanner = input.scanner.trim();
  const controlReference = input.controlReference.trim();

  if (scanner === '') issues.push(`Name the app or device that produced the ${SCAN_LABELS[input.kind].toLowerCase()}.`);

  if (!isIsoDate(input.capturedOn)) {
    issues.push('Give the date the scan was taken.');
  } else if (input.capturedOn > today) {
    issues.push('The scan cannot have been taken in the future.');
  }

  if (input.declaredAccuracyMm !== null) {
    if (!Number.isFinite(input.declaredAccuracyMm) || input.declaredAccuracyMm <= 0) {
      issues.push('Declared accuracy must be a positive number of millimetres.');
    } else if (input.declaredAccuracyMm > MAX_DECLARED_ACCURACY_MM) {
      issues.push(`Declared accuracy above ${MAX_DECLARED_ACCURACY_MM} mm is not a measurement of anything.`);
    }
  }

  if (input.checkedAgainstControl && controlReference === '') {
    issues.push('Name the dimension the scan was checked against.');
  }

  if (issues.length > 0) return { ok: false, issues, evidence: null };

  const accuracyText =
    input.declaredAccuracyMm === null ? 'accuracy not stated' : `declared accuracy ±${Math.round(input.declaredAccuracyMm)} mm`;
  const checkText = input.checkedAgainstControl
    ? `checked against ${controlReference}.`
    : 'not checked against an independent dimension, so it cannot carry order grade.';

  return {
    ok: true,
    issues: [],
    evidence: {
      note: [
        `${SCAN_LABELS[input.kind]} from ${scanner}, taken ${input.capturedOn}, ${accuracyText};`,
        checkText,
        'Scan file kept on the device; not uploaded.',
      ].join(' '),
      accuracyClaimMm: input.declaredAccuracyMm === null ? null : Math.round(input.declaredAccuracyMm),
      accuracyBasis: input.checkedAgainstControl ? 'verified_by_test' : 'operator_estimate',
      isVerified: input.checkedAgainstControl,
    },
  };
}

/** A one-line status for the job, so a scan never looks more trusted than it is. */
export function describeScanRecord(record: { sourceKind: string; isVerified: boolean; accuracyClaimMm: number | null }): string {
  const kind = record.sourceKind === 'lidar' ? 'LiDAR' : record.sourceKind === 'ar_depth' ? 'AR depth' : 'Scan';
  const accuracy = record.accuracyClaimMm === null ? 'no declared accuracy' : `±${record.accuracyClaimMm} mm`;
  const trust = record.isVerified
    ? record.sourceKind === 'lidar'
      ? 'checked against a control dimension'
      : 'checked, but AR depth stays estimate grade'
    : 'not checked, so estimate grade only';
  return `${kind} · ${accuracy} · ${trust}`;
}
