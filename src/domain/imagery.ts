/**
 * Where aerial imagery came from, and what its licence allows it to be used for.
 *
 * An outline traced over imagery is only as trustworthy as the image underneath it. The app
 * therefore records the source, the capture date, the licence and the attribution with the
 * geometry, and refuses to treat imagery it knows nothing about as a measurement source.
 *
 * The licence is a legal constraint, not a quality score: imagery licensed for reference only
 * is still useful for tracing a roof, but every dimension taken from it has to be confirmed
 * before anything is manufactured. Nothing here assumes a provider grants measurement rights.
 */

export type ImagerySource = 'aerial_provider' | 'drone' | 'council' | 'satellite' | 'site_photo' | 'other';

export type ImageryLicence =
  /** The operator's licence allows measuring from this imagery. */
  | 'measurement_permitted'
  /** The imagery may be looked at and traced, but not used as the measurement source. */
  | 'reference_only'
  /** Nobody has recorded what the licence allows. */
  | 'unknown';

export type ImageryRecord = {
  source: ImagerySource;
  /** Who supplied it: a provider, the council, or the capture device. */
  provider: string;
  /** ISO date of capture, or null when the provider did not state one. */
  capturedAt: string | null;
  licence: ImageryLicence;
  /** The credit line the licence requires. */
  attribution: string;
  /** The file or URL the pixels actually came from. */
  reference: string;
};

export type ImageryIssues = {
  blocking: string[];
  warnings: string[];
};

export const IMAGERY_SOURCES: { value: ImagerySource; label: string }[] = [
  { value: 'aerial_provider', label: 'Aerial survey provider' },
  { value: 'drone', label: 'Drone capture' },
  { value: 'council', label: 'Council or government imagery' },
  { value: 'satellite', label: 'Satellite imagery' },
  { value: 'site_photo', label: 'Site photograph' },
  { value: 'other', label: 'Other source' },
];

export const IMAGERY_LICENCES: { value: ImageryLicence; label: string }[] = [
  { value: 'measurement_permitted', label: 'Licensed for measurement' },
  { value: 'reference_only', label: 'Reference only' },
  { value: 'unknown', label: 'Not recorded' },
];

const ISO_DATE = /^\d{4}-\d{2}-\d{2}/;

function isDate(value: string): boolean {
  return ISO_DATE.test(value) && !Number.isNaN(Date.parse(value));
}

/** A record that names a provider and a licence that permits measuring. Nothing is assumed. */
export function isMeasurementPermitted(record: ImageryRecord | null | undefined): boolean {
  return Boolean(record && record.licence === 'measurement_permitted' && record.provider.trim());
}

export function imageryIssues(record: ImageryRecord | null | undefined): ImageryIssues {
  if (!record) {
    return {
      blocking: [
        'Record where the aerial imagery came from and under what licence it may be used before measuring from it.',
      ],
      warnings: [],
    };
  }

  const blocking: string[] = [];
  const warnings: string[] = [];

  if (!record.provider.trim()) {
    blocking.push('Name the provider or device that supplied the imagery.');
  }
  if (record.licence === 'unknown') {
    blocking.push(
      'The imagery licence is not recorded, so this geometry cannot be measured from it. Record what the licence allows.',
    );
  }
  if (record.capturedAt !== null && !isDate(record.capturedAt)) {
    blocking.push('The imagery capture date is not a date. Use YYYY-MM-DD, or leave it empty.');
  }

  if (record.licence === 'reference_only') {
    warnings.push(
      'This imagery is licensed for reference only. Trace from it, then confirm every dimension on site before release.',
    );
  }
  if (record.capturedAt === null) {
    warnings.push('The imagery capture date is not recorded, so the age of the image is unknown.');
  }
  if (!record.attribution.trim()) {
    warnings.push(
      'No attribution is recorded. Most imagery licences require the credit line wherever the work is published.',
    );
  }

  return { blocking, warnings };
}

function licenceLabel(licence: ImageryLicence): string {
  if (licence === 'measurement_permitted') return 'licensed for measurement';
  if (licence === 'reference_only') return 'reference only';
  return 'licence not recorded';
}

export function describeImagery(record: ImageryRecord | null | undefined): string {
  if (!record) return 'No imagery recorded';
  const provider = record.provider.trim() || 'Imagery provider not named';
  const captured =
    record.capturedAt && isDate(record.capturedAt)
      ? `captured ${record.capturedAt.slice(0, 10)}`
      : 'capture date not recorded';
  return `${provider}, ${captured}, ${licenceLabel(record.licence)}`;
}

/**
 * The provider and capture facts a capture already knows, paired with the licence the operator
 * states. The licence is passed in rather than defaulted, because a capture proves where the
 * pixels came from and nothing about what may be done with them.
 */
export function imageryFromCapture(
  capture: { provider: string; attribution: string; capturedAt: string | null; reference: string },
  licence: ImageryLicence,
): ImageryRecord {
  return {
    source: 'aerial_provider',
    provider: capture.provider,
    capturedAt: capture.capturedAt,
    licence,
    attribution: capture.attribution,
    reference: capture.reference,
  };
}
