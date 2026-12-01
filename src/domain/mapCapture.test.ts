import { describe, expect, it } from 'vitest';
import {
  MAPTILER_SATELLITE_MAX_ZOOM,
  MapCaptureError,
  captureBounds,
  captureGrade,
  captureProvenanceLines,
  captureReference,
  captureSizeMm,
  candidateToPlanMm,
  groundSampleMmPerPx,
  lngLatToPixel,
  pixelToLngLat,
  polygonAreaM2,
  polygonLengthM,
  type MapCapture,
} from '@/domain/mapCapture';

const BENDIGO = { lat: -36.757, lng: 144.2794 };

function captureAt(zoom: number, widthPx = 1024, heightPx = 768): MapCapture {
  const bounds = captureBounds(BENDIGO, zoom, widthPx, heightPx);
  return {
    provider: 'MapTiler',
    attribution: '© MapTiler © OpenStreetMap contributors',
    capturedAt: '2026-11-28T04:00:00.000Z',
    zoom,
    maxSourceZoom: MAPTILER_SATELLITE_MAX_ZOOM,
    centre: BENDIGO,
    widthPx,
    heightPx,
    groundSampleMmPerPx: groundSampleMmPerPx(BENDIGO.lat, zoom),
    bounds,
    imageUrl: 'data:image/png;base64,',
  };
}

describe('ground sample distance', () => {
  it('halves for every zoom level', () => {
    const at18 = groundSampleMmPerPx(BENDIGO.lat, 18);
    const at19 = groundSampleMmPerPx(BENDIGO.lat, 19);
    expect(at19).toBeCloseTo(at18 / 2, 6);
  });

  it('matches the Web Mercator tile scheme at Bendigo', () => {
    // 40075016.686 m · cos(36.757°) / (512 · 2^19) = 0.1196 m per pixel
    expect(groundSampleMmPerPx(BENDIGO.lat, 19)).toBeCloseTo(119.6, 0);
  });

  it('shrinks towards the poles, because a degree of longitude does', () => {
    expect(groundSampleMmPerPx(-60, 19)).toBeLessThan(groundSampleMmPerPx(-10, 19));
  });

  it('divides by the device pixel ratio, because a canvas is measured in device pixels', () => {
    expect(groundSampleMmPerPx(BENDIGO.lat, 19, 2)).toBeCloseTo(groundSampleMmPerPx(BENDIGO.lat, 19) / 2, 6);
  });

  it('refuses a latitude the projection cannot represent', () => {
    expect(() => groundSampleMmPerPx(89, 19)).toThrow(MapCaptureError);
  });

  it('refuses a zoom outside the scheme', () => {
    expect(() => groundSampleMmPerPx(BENDIGO.lat, 30)).toThrow(MapCaptureError);
  });
});

describe('capture bounds', () => {
  it('brackets the centre and is ordered west, south, east, north', () => {
    const bounds = captureBounds(BENDIGO, 19, 1024, 768);
    expect(bounds.west).toBeLessThan(BENDIGO.lng);
    expect(bounds.east).toBeGreaterThan(BENDIGO.lng);
    expect(bounds.south).toBeLessThan(BENDIGO.lat);
    expect(bounds.north).toBeGreaterThan(BENDIGO.lat);
  });

  it('covers the number of metres the scale implies', () => {
    const zoom = 19;
    const gsd = groundSampleMmPerPx(BENDIGO.lat, zoom);
    const bounds = captureBounds(BENDIGO, zoom, 1024, 768);
    const west = lngLatToPixel(bounds, 1024, 768, { lat: BENDIGO.lat, lng: bounds.west });
    const east = lngLatToPixel(bounds, 1024, 768, { lat: BENDIGO.lat, lng: bounds.east });
    expect(east.x - west.x).toBeCloseTo(1024, 6);
    expect((east.x - west.x) * gsd).toBeCloseTo(1024 * gsd, 3);
  });
});

describe('pixel and ground coordinates', () => {
  const zoom = 19;
  const bounds = captureBounds(BENDIGO, zoom, 1024, 768);

  it('puts the centre at the middle of the raster', () => {
    const pixel = lngLatToPixel(bounds, 1024, 768, BENDIGO);
    expect(pixel.x).toBeCloseTo(512, 6);
    expect(pixel.y).toBeCloseTo(384, 6);
  });

  it('round-trips a corner without drift', () => {
    const pixel = { x: 137, y: 611 };
    const ground = pixelToLngLat(bounds, 1024, 768, pixel);
    const back = lngLatToPixel(bounds, 1024, 768, ground);
    expect(back.x).toBeCloseTo(pixel.x, 6);
    expect(back.y).toBeCloseTo(pixel.y, 6);
  });

  it('interpolates vertically through Mercator y, not through latitude', () => {
    // Over a 122 m view the two are indistinguishable; over the continent they are not, which is
    // why the projection is used rather than a straight-line latitude interpolation.
    const wide = { west: 113, east: 154, south: -44, north: -10 };
    const midLat = (wide.north + wide.south) / 2;
    const byMercator = lngLatToPixel(wide, 1000, 1000, { lat: midLat, lng: 144 }).y;
    expect(Math.abs(byMercator - 500)).toBeGreaterThan(5);
  });

  it('refuses bounds that are not a rectangle on the ground', () => {
    expect(() => lngLatToPixel({ west: 1, east: 0, south: 0, north: 1 }, 10, 10, BENDIGO)).toThrow(MapCaptureError);
  });
});

describe('capture size', () => {
  it('turns pixels into whole millimetres of ground', () => {
    expect(captureSizeMm(1024, 768, 119.6)).toEqual({ widthMm: 122470, heightMm: 91853 });
  });

  it('refuses a non-positive scale', () => {
    expect(() => captureSizeMm(10, 10, 0)).toThrow(MapCaptureError);
  });
});

describe('ground polygons', () => {
  // A 20 m × 10 m rectangle near Bendigo, built from the scale so the expectation is physical.
  const gsd = groundSampleMmPerPx(BENDIGO.lat, 19);
  const widthPx = Math.round(20000 / gsd);
  const heightPx = Math.round(10000 / gsd);
  const bounds = captureBounds(BENDIGO, 19, 1024, 768);
  const corner = (x: number, y: number) => pixelToLngLat(bounds, 1024, 768, { x: 100 + x, y: 100 + y });
  const rectangle = [corner(0, 0), corner(widthPx, 0), corner(widthPx, heightPx), corner(0, heightPx)];

  it('measures area geodesically, so a rectangle is its true size', () => {
    expect(polygonAreaM2(rectangle)).toBeGreaterThan(195);
    expect(polygonAreaM2(rectangle)).toBeLessThan(205);
  });

  it('measures perimeter geodesically', () => {
    expect(polygonLengthM(rectangle)).toBeGreaterThan(58);
    expect(polygonLengthM(rectangle)).toBeLessThan(62);
  });

  it('refuses a polygon with fewer than three corners', () => {
    expect(() => polygonAreaM2([corner(0, 0), corner(10, 10)])).toThrow(MapCaptureError);
  });
});

describe('detector outlines', () => {
  const outline: [number, number][] = [
    [100, 100],
    [400, 100],
    [400, 300],
    [100, 300],
  ];

  it('turns pixels into plan millimetres at the capture scale', () => {
    const plan = candidateToPlanMm(outline, { captureWidthPx: 1024, analysisWidthPx: 1024, groundSampleMmPerPx: 120 });
    expect(plan).toEqual([
      { xMm: 12000, yMm: 12000 },
      { xMm: 48000, yMm: 12000 },
      { xMm: 48000, yMm: 36000 },
      { xMm: 12000, yMm: 36000 },
    ]);
  });

  it('scales for a detector that answered against a resized copy', () => {
    // The detector saw a 512 px wide copy of a 1024 px capture, so its pixels are twice the size.
    const plan = candidateToPlanMm(outline, { captureWidthPx: 1024, analysisWidthPx: 512, groundSampleMmPerPx: 120 });
    expect(plan[1]).toEqual({ xMm: 96000, yMm: 24000 });
  });

  it('keeps y pointing south, as the plan frame does', () => {
    const plan = candidateToPlanMm([[0, 500]], { captureWidthPx: 1024, analysisWidthPx: null, groundSampleMmPerPx: 120 });
    expect(plan[0].yMm).toBe(60000);
  });

  it('refuses a capture with no width rather than dividing by zero', () => {
    expect(() => candidateToPlanMm(outline, { captureWidthPx: 0, analysisWidthPx: null, groundSampleMmPerPx: 120 })).toThrow(
      MapCaptureError,
    );
  });
});

describe('grade and provenance', () => {
  it('is estimate grade and says why', () => {
    const grade = captureGrade(captureAt(19));
    expect(grade.grade).toBe('ESTIMATE_GRADE');
    expect(grade.atNativeResolution).toBe(true);
    expect(grade.reasons.join(' ')).toMatch(/not a survey/);
    expect(grade.reasons.join(' ')).toMatch(/on-site measurement/);
  });

  it('flags a view zoomed past the provider’s native imagery', () => {
    expect(captureGrade(captureAt(MAPTILER_SATELLITE_MAX_ZOOM + 1)).atNativeResolution).toBe(false);
  });

  it('records the provider, the scale and the ground size', () => {
    const lines = captureProvenanceLines(captureAt(19)).join(' ');
    expect(lines).toContain('MapTiler');
    expect(lines).toContain('120 mm per pixel');
    expect(lines).toContain('north-up');
    expect(lines).toContain('ESTIMATE GRADE');
  });

  it('keeps a storable reference that carries no imagery', () => {
    const reference = captureReference(captureAt(19));
    expect(reference).toContain('MapTiler');
    expect(reference).toContain('1024x768');
    expect(reference).not.toContain('data:');
    expect(reference.length).toBeLessThan(120);
  });
});
