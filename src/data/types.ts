import type { GeometryRevision } from '@/domain/geometryRevision';
import type { SupplierOrder } from '@/domain/supplier';

import type { EvidenceKind, FlashingKind, MeasurementGrade, PlaneGeometry, SourceType } from '@/domain/types';

export type Id = string;

export type Company = {
  id: Id;
  displayName: string;
  legalName: string | null;
  abn: string | null;
  gstRegistered: boolean | null;
  gstRateBp: number;
  gstRateConfirmed: boolean;
  address: string | null;
  email: string | null;
  phone: string | null;
  /** Who a material order is sent to. Null until the operator records it. */
  supplierName: string | null;
  supplierEmail: string | null;
  supplierAccount: string | null;
  supplierNotes: string | null;
  labourRateCentsPerM2: number;
  /** What an installed square metre costs the business. Null until the operator records it. */
  labourCostCentsPerM2: number | null;
  defaultMarginBp: number;
};

export type Customer = {
  id: Id;
  name: string;
  contactName: string;
  email: string;
  phone: string;
  address: string;
  notes: string;
  sourceType: SourceType;
  createdAt: string;
  updatedAt: string;
};

export type JobStatus =
  | 'draft'
  | 'measured'
  | 'geometry_validated'
  | 'calculated'
  | 'quoted'
  | 'won'
  | 'invoiced'
  | 'paid'
  | 'lost';

export type Job = {
  id: Id;
  customerId: Id;
  jobNumber: string;
  title: string;
  siteAddress: string;
  status: JobStatus;
  notes: string;
  sourceType: SourceType;
  profileId: Id | null;
  crsEpsg: number | null;
  operatorApproved: boolean;
  /** When the approval was recorded; null when never approved. */
  operatorApprovedAt: string | null;
  /** Fingerprint of the roof geometry the operator approved. */
  operatorApprovedFingerprint: string | null;
  /**
   * The exact geometry revision and calculation the approval was given for. Together with the
   * fingerprint these are the whole approval: one without the others authorises nothing.
   */
  operatorApprovedRevisionId: string | null;
  operatorApprovedSnapshotId: string | null;
  /**
   * Gutter overhang for this job, in millimetres of horizontal projection. Sheets run past
   * the eave by this much, so the sheeted area and sheet lengths include it. A plane can
   * override it where an edge differs.
   */
  gutterOverhangMm: number;
  /** Roof colour the customer chose. Null until recorded: a colour is never assumed. */
  colour: string | null;
  /** Date the material is needed on site. Null until recorded. */
  requiredBy: string | null;
  createdAt: string;
  updatedAt: string;
};

export type Plane = PlaneGeometry & { id: Id; jobId: Id };

export type Flashing = {
  id: Id;
  jobId: Id;
  kind: FlashingKind;
  lengthMm: number;
  source: 'DERIVED' | 'ENTERED';
};

export type Evidence = {
  id: Id;
  jobId: Id;
  sourceKind: EvidenceKind;
  note: string;
  accuracyClaimMm: number | null;
  accuracyBasis: 'unknown' | 'operator_estimate' | 'manufacturer_spec' | 'verified_by_test';
  isVerified: boolean;
  createdAt: string;
};

export type Measurement = {
  id: Id;
  jobId: Id;
  evidenceId: Id;
  kind: 'control_dimension' | 'plane_width' | 'plane_length' | 'ridge' | 'valley' | 'other';
  label: string;
  valueMm: number;
  toleranceMm: number | null;
  grade: MeasurementGrade;
  isActive: boolean;
  createdAt: string;
};

/**
 * Everything a calculation needs from a roofing product, plus the evidence that the numbers came
 * from the manufacturer rather than from an estimate. The application never supplies a value here.
 */
export type CatalogueSpecification = {
  manufacturer: string;
  name: string;
  material: string;
  thicknessMm: number | null;
  coating: string;
  effectiveCoverMm: number | null;
  minPitchDeg: number | null;
  maxLengthMm: number | null;
  lapLongitudinalMm: number | null;
  lapTransverseMm: number | null;
  sheetPriceCentsPerM: number | null;
  fixingPerSheet: number | null;
  flashingGirthMm: number | null;
  /** Derived from the specification and the evidence; never set by hand. */
  verificationState: 'PLACEHOLDER' | 'PARTIAL' | 'VERIFIED';
  priceBasis: 'SYNTHETIC' | 'ENTERED';
  /** A synthetic record can never be verified: it is demonstration data, not a manufacturer fact. */
  sourceType: SourceType;
  sourceNote: string;
  /** Manufacturer document the specification was read from, and its own revision. */
  sourceDocument: string;
  sourceRevision: string;
  /** Set only by an explicit operator verification. Cleared when the specification changes. */
  verifiedAt: string | null;
  verifiedBy: string;
  effectiveFrom: string;
};

export type CatalogueProfile = CatalogueSpecification & {
  id: Id;
  revision: string;
  /** Archived products stay on record and keep their history, but cannot be chosen for new work. */
  archivedAt: string | null;
};

/** A specification that has been replaced. Kept verbatim so a calculation can be traced back to it. */
export type CatalogueRevision = {
  id: Id;
  profileId: Id;
  revision: string;
  supersededAt: string;
  supersededByRevision: string;
  spec: CatalogueSpecification;
};

export type DocLine = {
  key: string;
  description: string;
  qtyMicro: number;
  unit: string;
  unitPriceCents: number;
  isPlaceholder: boolean;
};

export type DocumentTotals = {
  subtotalCents: number;
  gstCents: number;
  totalCents: number;
};

export type Estimate = {
  id: Id;
  jobId: Id;
  revision: number;
  lines: DocLine[];
  marginBp: number;
  labourCents: number;
  totals: DocumentTotals;
  fingerprint: string;
  createdAt: string;
  updatedAt: string;
};

/**
 * Everything a customer sees on an issued document, captured at the moment of issue so a
 * reprint does not follow later edits to the business, customer, job or catalogue.
 * `fingerprint` covers this content and nothing that changes afterwards.
 */
export type DocumentSnapshot = {
  version: 1;
  capturedAt: string;
  kind: 'QUOTE' | 'INVOICE';
  heading: string;
  number: string;
  issuedAt: string | null;
  validUntil: string | null;
  dueDate: string | null;
  business: { name: string; detail: string[] };
  customer: { name: string; detail: string[] };
  job: { title: string; site: string; number: string };
  lines: {
    description: string;
    qtyMicro: number;
    unit: string;
    unitPriceCents: number;
    amountCents: number;
    unverified: boolean;
  }[];
  totals: { subtotalCents: number; gstCents: number; totalCents: number; gstApplied: boolean; gstRateBp: number };
  notes: string[];
  provenance: { catalogueVerified: boolean; catalogueRevision: string | null; recordType: SourceType };
  fingerprint: string;
};

export type QuoteStatus = 'draft' | 'issued' | 'accepted' | 'declined';

export type Quote = {
  id: Id;
  jobId: Id;
  number: string;
  revision: number;
  status: QuoteStatus;
  lines: DocLine[];
  totals: DocumentTotals;
  gstApplied: boolean;
  gstRateBp: number;
  issuedAt: string | null;
  validUntil: string | null;
  fingerprint: string;
  /** Roof revision the quote was priced from; null on quotes issued before revision stamping. */
  geometryFingerprint: string | null;
  /** Captured at issue; null on a draft or on a document issued before snapshots existed. */
  snapshot: DocumentSnapshot | null;
  createdAt: string;
};

/** A stale draft is superseded, never edited or deleted, so the billing history stays complete. */
export type InvoiceStatus = 'draft' | 'issued' | 'voided' | 'superseded';

export type Invoice = {
  id: Id;
  jobId: Id;
  number: string;
  quoteId: Id | null;
  status: InvoiceStatus;
  lines: DocLine[];
  totals: DocumentTotals;
  gstRegisteredSnapshot: boolean | null;
  gstRateBp: number;
  issuedAt: string | null;
  dueDate: string | null;
  voidReason: string | null;
  fingerprint: string;
  /** Roof revision this invoice bills, copied from the source quote when it is drafted. */
  geometryFingerprint: string | null;
  /** Set when a stale draft is replaced by a fresh draft for the current roof revision. */
  supersededByInvoiceId: Id | null;
  /** Captured at issue; null on a draft or on a document issued before snapshots existed. */
  snapshot: DocumentSnapshot | null;
  createdAt: string;
};

export type Payment = {
  id: Id;
  jobId: Id;
  amountCents: number;
  receivedAt: string;
  method: 'bank_transfer' | 'cash' | 'card' | 'cheque' | 'other';
  reference: string;
  idempotencyKey: string;
  createdAt: string;
};

export type Allocation = {
  id: Id;
  paymentId: Id;
  invoiceId: Id;
  amountCents: number;
  createdAt: string;
};

export type CalcSnapshot = {
  id: Id;
  jobId: Id;
  createdAt: string;
  inputFingerprint: string;
  outputFingerprint: string;
  engineVersion: string;
  totalSheets: number;
  totalSheetLengthMm: number;
  areaMm2: number;
  blockingIssues: number;
  executedIn: 'client' | 'server';
  isAuthoritative: boolean;
  /** The accepted geometry this calculation was made from, when the job has one. */
  geometryRevisionId?: string | null;
  /** The product and its catalogue revision this calculation priced against. */
  profileId?: string | null;
  catalogueRevision?: string | null;
};

export type ActivityEvent = {
  id: Id;
  at: string;
  type: string;
  subjectType: 'customer' | 'job' | 'estimate' | 'quote' | 'invoice' | 'payment' | 'catalogue' | 'company';
  subjectId: Id;
  detail: string;
};

export type SupplierExportFormat = 'pdf' | 'csv';

/**
 * One supplier order exactly as it was written out. History: never edited, never deleted.
 * `payload` is the whole order, so the record answers "what did we send?" without
 * rebuilding it from records that have moved since.
 */
export type SupplierExport = {
  id: Id;
  jobId: Id;
  number: string;
  generatedAt: string;
  adapter: string;
  format: SupplierExportFormat;
  status: 'READY' | 'BLOCKED';
  bomFingerprint: string;
  calcInputFingerprint: string | null;
  calcOutputFingerprint: string | null;
  engineVersion: string | null;
  totalSheets: number;
  totalSheetLengthMm: number;
  payload: SupplierOrder;
  createdAt: string;
};

export type AppState = {
  version: number;
  company: Company;
  customers: Customer[];
  jobs: Job[];
  planes: Plane[];
  flashings: Flashing[];
  evidence: Evidence[];
  measurements: Measurement[];
  catalogue: CatalogueProfile[];
  estimates: Estimate[];
  quotes: Quote[];
  invoices: Invoice[];
  payments: Payment[];
  allocations: Allocation[];
  snapshots: CalcSnapshot[];
  supplierExports: SupplierExport[];
  geometryRevisions: GeometryRevision[];
  catalogueRevisions: CatalogueRevision[];
  activity: ActivityEvent[];
};
