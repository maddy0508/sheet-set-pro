export type Id = string;

export type SourceType = 'SYNTHETIC' | 'TEST' | 'REAL';

export type MeasurementGrade = 'ESTIMATE_GRADE' | 'ORDER_GRADE';

export type EvidenceKind =
  | 'manual'
  | 'plan'
  | 'photograph'
  | 'aerial'
  | 'lidar'
  | 'ar_depth'
  | 'ai_assisted';

export type FlashingKind = 'ridge' | 'hip' | 'valley' | 'barge' | 'apron' | 'box_gutter' | 'eave';

export type PlaneGeometry = {
  ref: string;
  /** Plan position of the plane's lower-left corner, in millimetres. */
  xMm: number;
  yMm: number;
  /** Width across the slope. */
  widthMm: number;
  /** Length up the slope, measured along the roof surface. */
  lengthMm: number;
  pitchMicrodeg: number;
  /** Direction water runs off; the eave is the low edge. Defaults to south. */
  fall?: 'north' | 'south' | 'east' | 'west';
  /** Ridge length across the slope. Shorter than the eave width makes a hip end. */
  ridgeWidthMm?: number | null;
  /**
   * Horizontal projection of the sheet past this plane's eave, in millimetres. Null means
   * "use the job's gutter overhang". Applied at the eave only: a ridge, hip or valley is a
   * join in the roof, not an edge the sheet runs past.
   */
  eaveOverhangMm?: number | null;
};

export type BomCategory = 'sheet' | 'flashing' | 'fastener' | 'accessory' | 'consumable';

export type BomLine = {
  key: string;
  description: string;
  category: BomCategory;
  /** Cut length for a sheet; absent for anything else. */
  lengthMm?: number;
  /** What is ordered: the base run plus any lap allowance. */
  quantityMicro: number;
  /** Measured or derived run before the lap, where the line has one. */
  baseQuantityMicro?: number;
  /** Lap allowance in basis points, null where no rule is established. */
  allowanceBp?: number | null;
  /** The lap allowance itself, in the line's unit. */
  lapQuantityMicro?: number;
  unit: string;
  unitPriceCents: number;
  isPlaceholder: boolean;
  note?: string;
};

export type ValidationSeverity = 'blocking' | 'warning' | 'info';

export type ValidationIssue = {
  ruleId: string;
  severity: ValidationSeverity;
  message: string;
  subjectRef?: string;
};
