import { useCallback, useEffect, useRef, useState } from 'react';
import type { Map as MapLibreMap, StyleSpecification } from 'maplibre-gl';
import {
  MapTilerError,
  MAPTILER_ATTRIBUTION,
  configuredMapTilerKey,
  searchAddress,
  satelliteStyle,
  type AddressResult,
} from '@/data/mapTiler';
import { MAPTILER_SATELLITE_MAX_ZOOM, groundSampleMmPerPx, type MapCapture } from '@/domain/mapCapture';
import { Field, Notice, TextInput } from '@/ui';

/**
 * The map: find the property, look at the imagery the provider actually has, frame it, capture it.
 *
 * The map itself is never measured from. Measurement happens on the captured raster, whose scale
 * is fixed and recorded, because a live map can be zoomed or panned a pixel at a time and a
 * polygon drawn on it would have no stable meaning. North-up is enforced here — rotation and
 * pitch are disabled — so the captured raster's pixel grid really is the ground grid turned by
 * 90 degrees, which is the assumption the scale calculation rests on.
 *
 * MapLibre is loaded on demand: it is a large library and the rest of the application never
 * needs it.
 */

type Props = {
  onCapture: (capture: MapCapture) => void;
  /** Where the map should open: the job site, when it has been geocoded before. */
  initialCentre?: { lat: number; lng: number } | null;
  disabled?: boolean;
};

export function AerialMap({ onCapture, initialCentre, disabled = false }: Props) {
  const key = configuredMapTilerKey();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<AddressResult[]>([]);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [captureError, setCaptureError] = useState<string | null>(null);
  const [zoom, setZoom] = useState<number | null>(null);

  useEffect(() => {
    if (!key || !containerRef.current) return;
    let cancelled = false;
    let map: MapLibreMap | null = null;

    void (async () => {
      try {
        const maplibre = await import('maplibre-gl');
        await import('maplibre-gl/dist/maplibre-gl.css');
        if (cancelled || !containerRef.current) return;
        map = new maplibre.Map({
          container: containerRef.current,
          style: satelliteStyle(key) as unknown as StyleSpecification,
          center: [initialCentre?.lng ?? 144.2794, initialCentre?.lat ?? -36.757],
          zoom: initialCentre ? 19 : 16,
          maxZoom: MAPTILER_SATELLITE_MAX_ZOOM,
          minZoom: 3,
          // The capture is read back off the canvas, which needs the buffer kept.
          canvasContextAttributes: { preserveDrawingBuffer: true },
          attributionControl: { compact: true },
          dragRotate: false,
          pitchWithRotate: false,
          touchPitch: false,
        });
        map.touchZoomRotate.disableRotation();
        map.keyboard.disableRotation();
        map.on('load', () => {
          if (!cancelled) setReady(true);
        });
        map.on('zoomend', () => setZoom(map?.getZoom() ?? null));
        map.on('error', (event) => {
          const message = event.error instanceof Error ? event.error.message : String(event.error ?? 'unknown');
          if (/tiles?|sprite|glyph/i.test(message) && !cancelled) setLoadError(`The imagery could not be loaded: ${message}`);
        });
        mapRef.current = map;
        setZoom(map.getZoom());
      } catch (caught) {
        if (!cancelled) setLoadError(`The map library could not be loaded: ${caught instanceof Error ? caught.message : String(caught)}`);
      }
    })();

    return () => {
      cancelled = true;
      mapRef.current?.remove();
      mapRef.current = null;
      setReady(false);
    };
  }, [initialCentre?.lat, initialCentre?.lng, key]);

  const runSearch = useCallback(async () => {
    if (!key) return;
    const trimmed = query.trim();
    if (trimmed.length < 3) {
      setSearchError('Type at least three characters of the street address.');
      return;
    }
    setSearching(true);
    setSearchError(null);
    try {
      const found = await searchAddress(trimmed, { key, country: 'au' });
      setResults(found);
      if (found.length === 0) setSearchError('No address matched. Try a street number, street and suburb.');
    } catch (caught) {
      setResults([]);
      setSearchError(caught instanceof MapTilerError ? caught.message : caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSearching(false);
    }
  }, [key, query]);

  const goTo = useCallback((result: AddressResult) => {
    const map = mapRef.current;
    if (!map) return;
    setResults([]);
    if (result.bbox) {
      const [west, south, east, north] = result.bbox;
      map.fitBounds(
        [
          [west, south],
          [east, north],
        ],
        { padding: 80, maxZoom: MAPTILER_SATELLITE_MAX_ZOOM, duration: 800 },
      );
      return;
    }
    map.flyTo({ center: [result.lng, result.lat], zoom: 19, duration: 800 });
  }, []);

  const capture = useCallback(() => {
    const map = mapRef.current;
    if (!map) return;
    setCaptureError(null);
    try {
      const canvas = map.getCanvas();
      const ratio = window.devicePixelRatio || 1;
      const centre = map.getCenter();
      const zoomNow = map.getZoom();
      const bounds = map.getBounds();
      const groundSample = groundSampleMmPerPx(centre.lat, zoomNow, ratio);
      let imageUrl: string;
      try {
        imageUrl = canvas.toDataURL('image/png');
      } catch {
        setCaptureError(
          'The browser would not let the imagery be copied off the map (cross-origin canvas). Capture is unavailable in this browser; trace the roof by hand in the Roof tab instead.',
        );
        return;
      }
      const captureRecord: MapCapture = {
        provider: 'MapTiler',
        attribution: MAPTILER_ATTRIBUTION,
        capturedAt: new Date().toISOString(),
        zoom: zoomNow,
        maxSourceZoom: MAPTILER_SATELLITE_MAX_ZOOM,
        centre: { lat: centre.lat, lng: centre.lng },
        widthPx: canvas.width,
        heightPx: canvas.height,
        groundSampleMmPerPx: groundSample,
        bounds: {
          west: bounds.getWest(),
          south: bounds.getSouth(),
          east: bounds.getEast(),
          north: bounds.getNorth(),
        },
        imageUrl,
      };
      onCapture(captureRecord);
    } catch (caught) {
      setCaptureError(caught instanceof Error ? caught.message : String(caught));
    }
  }, [onCapture]);

  if (!key) {
    return (
      <Notice tone="warn" data-testid="maptiler-unconfigured">
        <strong>Map imagery is not configured.</strong>
        <div style={{ marginTop: 6 }}>
          Set <code>VITE_MAPTILER_API_KEY</code> to a MapTiler Cloud <em>public browser key</em> and rebuild. The key is
          compiled into the page, so it must be restricted by origin in the MapTiler dashboard — never use a service
          token here. Until then, aerial capture works from an image file or URL below.
        </div>
      </Notice>
    );
  }

  const centre = mapRef.current?.getCenter() ?? null;
  const gsdMm = zoom === null || !centre ? null : groundSampleMmPerPx(centre.lat, zoom, window.devicePixelRatio || 1);

  return (
    <div style={{ display: 'grid', gap: 12 }}>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <div style={{ flex: '1 1 260px', minWidth: 200 }}>
          <Field label="Find the property" hint="Street address, suburb and state">
            <TextInput
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void runSearch();
              }}
              placeholder="e.g. 12 View Street, Bendigo VIC"
              data-testid="maptiler-search"
            />
          </Field>
        </div>
        <button type="button" className="btn btn-secondary" onClick={() => void runSearch()} disabled={searching || !ready}>
          {searching ? 'Searching…' : 'Search'}
        </button>
        <button
          type="button"
          className="btn btn-primary"
          onClick={capture}
          disabled={!ready || disabled}
          title="Freeze this view so its scale is fixed, then measure on it"
        >
          Capture this view
        </button>
      </div>

      {searchError && <Notice tone="warn">{searchError}</Notice>}
      {loadError && <Notice tone="danger">{loadError}</Notice>}
      {captureError && <Notice tone="danger">{captureError}</Notice>}

      {results.length > 0 && (
        <ul className="plain" style={{ margin: 0, padding: 0, listStyle: 'none' }} data-testid="maptiler-results">
          {results.map((result) => (
            <li key={result.id} style={{ marginBottom: 4 }}>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => goTo(result)} style={{ textAlign: 'left' }}>
                {result.label}
              </button>
            </li>
          ))}
        </ul>
      )}

      <div
        ref={containerRef}
        data-testid="maptiler-map"
        style={{ height: 380, borderRadius: 10, overflow: 'hidden', border: '1px solid var(--line, #263340)' }}
      />

      <div className="small faint" style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
        <span>{MAPTILER_ATTRIBUTION}</span>
        {zoom !== null && <span>zoom {zoom.toFixed(2)}</span>}
        {gsdMm !== null && <span>· {Math.round(gsdMm)} mm per pixel at this zoom</span>}
        <span>· north-up, rotation disabled · estimate grade, not a survey</span>
      </div>
      {!ready && !loadError && <div className="small faint">Loading the map…</div>}
    </div>
  );
}
