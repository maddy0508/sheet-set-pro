import area from '@turf/area';
import length from '@turf/length';
import { lineString, polygon } from '@turf/helpers';

/**
 * Aerial imagery from a map provider, turned into something that can be measured.
 *
 * A satellite map is a north-up Web Mercator raster. Its scale is therefore known exactly from
 * the tile scheme: the world is `512 · 2^zoom` pixels across at the equator, and a degree of
 * longitude shrinks by `cos(latitude)`. That gives a ground sample distance for the *pixels of
 * the capture*, which is the one number the whole measurement rests on, so it is derived here
 * once and recorded with the geometry rather than re-guessed downstream.
 *
 * What this cannot give is survey accuracy. A provider draws its imagery at a fixed native zoom;
 * the true resolution of the photograph behind a pixel is never finer than that and may be
 * coarser, and the imagery itself carries orthorectification error. Everything produced from a
 * map capture is therefore ESTIMATE_GRADE and says so.
 */

/** WGS84 equatorial circumference, in metres: the width of the world at zoom 0. */
export const WEB_MERCATOR_CIRCUMFERENCE_M = 40075016.68557849;

/** MapLibre and MapTiler both serve 512-pixel raster tiles. */
export const TILE_PX = 512;

/**
 * The finest zoom the satellite raster is drawn at. Beyond it MapLibre would upsample, which
 * would hand back pixels smaller than the imagery behind them and quietly overstate precision.
 */
export const MAPTILER_SATELLITE_MAX_ZOOM = 20;

export type LngLat = { lng: number; lat: number };
export type Bounds = { west: number; south: number; east: number; north: number };

export type MapCapture = {
  /** Where the imagery came from, for the record. */
  provider: string;
  attribution: string;
  capturedAt: string;
  /** Map zoom the capture was taken at, and the provider's native maximum. */
  zoom: number;
  maxSourceZoom: number;
  centre: LngLat;
  /** Size of the captured raster, in its own pixels. */
  widthPx: number;
  heightPx: number;
  /** Ground sample distance of those pixels, in millimetres. */
  groundSampleMmPerPx: number;
  bounds: Bounds;
  /** The raster itself, as a data URL. Never written to the workspace. */
  imageUrl: string;
};

export class MapCaptureError extends Error {
  readonly code: 'INVALID_SCALE' | 'INVALID_BOUNDS' | 'OUTSIDE_CAPTURE';

  constructor(code: MapCaptureError['code'], message: string) {
    super(message);
    this.name = 'MapCaptureError';
    this.code = code;
  }
}

function toRadians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

function toDegrees(radians: number): number {
  return (radians * 180) / Math.PI;
}

/** Normalised Web Mercator y: 0 at the north edge of the world, 1 at the south edge. */
export function mercatorY(latDeg: number): number {
  const clamped = Math.max(-85.05112878, Math.min(85.05112878, latDeg));
  const rad = toRadians(clamped);
  return (1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2;
}

export function inverseMercatorY(y: number): number {
  const n = Math.PI * (1 - 2 * y);
  return toDegrees(Math.atan(Math.sinh(n)));
}

/** Width of the world in pixels at a zoom level, counting CSS pixels. */
export function worldSizePx(zoom: number): number {
  return TILE_PX * 2 ** zoom;
}

/**
 * Ground sample distance of a Web Mercator raster, in millimetres per pixel.
 *
 * `devicePixelRatio` is the screen's, because a captured canvas is measured in device pixels
 * while the tile scheme is defined in CSS pixels.
 */
export function groundSampleMmPerPx(latDeg: number, zoom: number, devicePixelRatio = 1): number {
  if (!Number.isFinite(latDeg) || Math.abs(latDeg) > 85.05112878) {
    throw new MapCaptureError('INVALID_SCALE', 'latitude is outside the Web Mercator range');
  }
  if (!Number.isFinite(zoom) || zoom < 0 || zoom > 24) {
    throw new MapCaptureError('INVALID_SCALE', 'zoom must be between 0 and 24');
  }
  if (!Number.isFinite(devicePixelRatio) || devicePixelRatio <= 0) {
    throw new MapCaptureError('INVALID_SCALE', 'device pixel ratio must be positive');
  }
  const metresPerCssPixel = (WEB_MERCATOR_CIRCUMFERENCE_M * Math.cos(toRadians(latDeg))) / worldSizePx(zoom);
  return (metresPerCssPixel * 1000) / devicePixelRatio;
}

/** The geographic bounds of a north-up, unpitched view of the given size. */
export function captureBounds(centre: LngLat, zoom: number, widthPx: number, heightPx: number): Bounds {
  if (!(widthPx > 0) || !(heightPx > 0)) {
    throw new MapCaptureError('INVALID_BOUNDS', 'a capture needs a width and a height');
  }
  const world = worldSizePx(zoom);
  const centreX = ((centre.lng + 180) / 360) * world;
  const centreY = mercatorY(centre.lat) * world;
  const west = ((centreX - widthPx / 2) / world) * 360 - 180;
  const east = ((centreX + widthPx / 2) / world) * 360 - 180;
  const north = inverseMercatorY((centreY - heightPx / 2) / world);
  const south = inverseMercatorY((centreY + heightPx / 2) / world);
  return { west, south, east, north };
}

function checkBounds(bounds: Bounds): void {
  const valid =
    Number.isFinite(bounds.west) &&
    Number.isFinite(bounds.east) &&
    Number.isFinite(bounds.north) &&
    Number.isFinite(bounds.south) &&
    bounds.east > bounds.west &&
    bounds.north > bounds.south;
  if (!valid) throw new MapCaptureError('INVALID_BOUNDS', 'the capture bounds are not a rectangle on the ground');
}

/**
 * A point on the ground to a pixel of the capture.
 *
 * The vertical interpolation runs through Mercator y, not through latitude: latitude is not
 * linear in screen space and using it would stretch the northern and southern edges of the roof.
 */
export function lngLatToPixel(bounds: Bounds, widthPx: number, heightPx: number, point: LngLat): { x: number; y: number } {
  checkBounds(bounds);
  const top = mercatorY(bounds.north);
  const bottom = mercatorY(bounds.south);
  return {
    x: ((point.lng - bounds.west) / (bounds.east - bounds.west)) * widthPx,
    y: ((top - mercatorY(point.lat)) / (top - bottom)) * heightPx,
  };
}

export function pixelToLngLat(bounds: Bounds, widthPx: number, heightPx: number, pixel: { x: number; y: number }): LngLat {
  checkBounds(bounds);
  const top = mercatorY(bounds.north);
  const bottom = mercatorY(bounds.south);
  const lng = bounds.west + (pixel.x / widthPx) * (bounds.east - bounds.west);
  const y = top - (pixel.y / heightPx) * (top - bottom);
  return { lng, lat: inverseMercatorY(y) };
}

/** Size of the captured raster on the ground, in whole millimetres. */
export function captureSizeMm(widthPx: number, heightPx: number, groundSampleMmPerPx: number): { widthMm: number; heightMm: number } {
  if (!(groundSampleMmPerPx > 0)) throw new MapCaptureError('INVALID_SCALE', 'ground sample distance must be positive');
  return {
    widthMm: Math.round(widthPx * groundSampleMmPerPx),
    heightMm: Math.round(heightPx * groundSampleMmPerPx),
  };
}

/** Plan area of a ground polygon in square metres, computed geodesically by Turf. */
export function polygonAreaM2(points: LngLat[]): number {
  if (points.length < 3) throw new MapCaptureError('INVALID_BOUNDS', 'a polygon needs at least three points');
  const ring = points.map((point) => [point.lng, point.lat]);
  ring.push(ring[0]);
  return area(polygon([ring]));
}

/** Perimeter of a ground polygon in metres, computed geodesically by Turf. */
export function polygonLengthM(points: LngLat[]): number {
  if (points.length < 2) throw new MapCaptureError('INVALID_BOUNDS', 'a line needs at least two points');
  const ring = points.map((point) => [point.lng, point.lat]);
  ring.push(ring[0]);
  return length(lineString(ring), { units: 'kilometers' }) * 1000;
}

/**
 * A detector's outline, in the pixels of the image it was given, to plan millimetres.
 *
 * The detector may answer against a resized copy of the capture, so its pixels are scaled by the
 * ratio between the two widths before the ground sample distance is applied. Both axes point the
 * same way as the plan frame: +x east, +y south.
 */
export function candidateToPlanMm(
  outline: [number, number][],
  input: { captureWidthPx: number; analysisWidthPx: number | null; groundSampleMmPerPx: number },
): { xMm: number; yMm: number }[] {
  if (!(input.captureWidthPx > 0)) throw new MapCaptureError('INVALID_SCALE', 'the capture has no width');
  const ratio = input.analysisWidthPx && input.analysisWidthPx > 0 ? input.captureWidthPx / input.analysisWidthPx : 1;
  const mmPerPixel = input.groundSampleMmPerPx * ratio;
  if (!(mmPerPixel > 0)) throw new MapCaptureError('INVALID_SCALE', 'ground sample distance must be positive');
  return outline.map(([x, y]) => ({ xMm: Math.round(x * mmPerPixel), yMm: Math.round(y * mmPerPixel) }));
}

export type CaptureGrade = {
  grade: 'ESTIMATE_GRADE';
  /** Why it cannot be order grade, in the operator's words. */
  reasons: string[];
  /** True when the provider draws the raster at its native zoom rather than upsampling it. */
  atNativeResolution: boolean;
};

/**
 * A map capture is never order grade. It says so with its reasons rather than leaving the
 * question to be assumed.
 */
export function captureGrade(capture: MapCapture): CaptureGrade {
  const atNativeResolution = capture.zoom <= capture.maxSourceZoom;
  const reasons = [
    `Imagery is ${capture.provider} satellite, not a survey.`,
    `Scale is ${Math.round(capture.groundSampleMmPerPx)} mm per pixel at zoom ${capture.zoom}, derived from the tile scheme.`,
    atNativeResolution
      ? 'The raster is drawn at the provider’s native zoom; the source photograph may still be coarser in regional areas.'
      : 'The view is zoomed past the provider’s native imagery, so the pixels are finer than the photograph behind them.',
    'An on-site measurement is required before anything is ordered from it.',
  ];
  return { grade: 'ESTIMATE_GRADE', reasons, atNativeResolution };
}

/** The lines that go into the evidence note and the revision provenance. */
export function captureProvenanceLines(capture: MapCapture): string[] {
  const size = captureSizeMm(capture.widthPx, capture.heightPx, capture.groundSampleMmPerPx);
  return [
    `${capture.provider} satellite imagery, ${capture.attribution}, captured ${capture.capturedAt}.`,
    `Zoom ${capture.zoom.toFixed(2)}, centre ${capture.centre.lat.toFixed(5)}, ${capture.centre.lng.toFixed(5)}.`,
    `Capture ${capture.widthPx}×${capture.heightPx} px at ${Math.round(capture.groundSampleMmPerPx)} mm per pixel`,
    `(${(size.widthMm / 1000).toFixed(1)} × ${(size.heightMm / 1000).toFixed(1)} m of ground), north-up and unpitched.`,
    'ESTIMATE GRADE: aerial imagery, not a survey.',
  ];
}

/** A short reference for the imagery, safe to store in the workspace. */
export function captureReference(capture: MapCapture): string {
  return [
    capture.provider,
    `z${capture.zoom.toFixed(2)}`,
    `${capture.centre.lat.toFixed(5)},${capture.centre.lng.toFixed(5)}`,
    `${capture.widthPx}x${capture.heightPx}`,
    `gsd${Math.round(capture.groundSampleMmPerPx)}`,
  ].join('/');
}
