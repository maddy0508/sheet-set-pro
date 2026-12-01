import type { ActivityEvent } from '@/data/types';

/**
 * The job timeline.
 *
 * Every entry is an event the application actually recorded when something happened; nothing is
 * derived, back-filled or invented. The only work done here is choosing the job's own events,
 * putting them in one predictable order, and naming each type in words a roofer reads without
 * translation.
 */

const LABELS: Record<string, string> = {
  'company.updated': 'Company settings changed',
  'customer.created': 'Customer added',
  'customer.updated': 'Customer details changed',
  'customer.deleted': 'Customer removed',
  'job.created': 'Job created',
  'job.updated': 'Job details changed',
  'job.approval.recorded': 'Measurement approved',
  'job.approval.withdrawn': 'Approval withdrawn',
  'roof.plane.added': 'Roof plane captured',
  'roof.geometry.drafted': 'Roof geometry drafted',
  'roof.geometry.accepted': 'Roof geometry accepted',
  'measurement.recorded': 'Measurement recorded',
  'measurement.superseded': 'Measurement superseded',
  'measurement.evidence.added': 'Measurement evidence added',
  'estimate.saved': 'Estimate saved',
  'estimate.repriced': 'Estimate repriced',
  'quote.issued': 'Quote issued',
  'invoice.drafted': 'Invoice drafted',
  'invoice.issued': 'Invoice issued',
  'invoice.voided': 'Invoice voided',
  'invoice.superseded': 'Invoice superseded',
  'payment.recorded': 'Payment recorded',
  'payment.allocated': 'Payment allocated to an invoice',
  'catalogue.created': 'Catalogue item created',
  'catalogue.updated': 'Catalogue item changed',
  'catalogue.revised': 'Catalogue item revised',
  'catalogue.archived': 'Catalogue item archived',
  'catalogue.restored': 'Catalogue item restored',
  'catalogue.verified': 'Catalogue specification verified',
  'catalogue.verification.withdrawn': 'Catalogue verification withdrawn',
  'demo.loaded': 'Sample data loaded',
};

/** A recorded type in words. Unknown types are made readable rather than shown as a raw key. */
export function describeActivityType(type: string): string {
  const known = LABELS[type];
  if (known) return known;
  const words = type.split(/[.\-_]+/).filter(Boolean);
  if (words.length === 0) return 'Activity';
  const sentence = words.join(' ');
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

function timeOf(event: ActivityEvent): number {
  const parsed = Date.parse(event.at);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * The events belonging to one job, newest first.
 *
 * Ordering is decided here rather than left to the order events happen to sit in the workspace, so
 * a timeline reads the same after a reload or after an offline write is replayed. Events sharing a
 * timestamp keep a stable order by id.
 */
export function jobTimeline(events: readonly ActivityEvent[], jobId: string): ActivityEvent[] {
  return events
    .filter((event) => event.subjectType === 'job' && event.subjectId === jobId)
    .slice()
    .sort((a, b) => timeOf(b) - timeOf(a) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
}
