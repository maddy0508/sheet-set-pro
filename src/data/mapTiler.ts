import { MAPTILER_SATELLITE_MAX_ZOOM } from '@/domain/mapCapture';

/**
 * MapTiler Cloud: satellite raster tiles and address search.
 *
 * The key used here is the *public* browser key that MapTiler issues for a website. It is read
 * from `VITE_MAPTILER_API_KEY`, which means it is compiled into the bundle and visible to anyone
 * who loads the page — that is what a browser key is for, and it is restricted in the MapTiler
 * dashboard by origin. A MapTiler *service* token can never be used here: it bypasses those
 * restrictions and must not appear in client code.
 *
 * Nothing in this module invents imagery. When no key is configured every entry point reports
 * that plainly and the map is not rendered.
 */

export const MAPTILER_ATTRIBUTION = '© MapTiler © OpenStreetMap contributors';

export type AddressResult = {
  id: string;
  /** The full address as the provider writes it. */
  label: string;
  lng: number;
  lat: number;
  /** West, south, east, north, when the provider returned a box. */
  bbox: [number, number, number, number] | null;
  kind: string;
};

export class MapTilerError extends Error {
  readonly code: 'NOT_CONFIGURED' | 'HTTP' | 'PARSE';

  constructor(code: MapTilerError['code'], message: string) {
    super(message);
    this.name = 'MapTilerError';
    this.code = code;
  }
}

export function configuredMapTilerKey(): string | null {
  const value = import.meta.env.VITE_MAPTILER_API_KEY?.trim();
  return value ? value : null;
}

export function isMapTilerConfigured(): boolean {
  return configuredMapTilerKey() !== null;
}

/**
 * A raster-only style: satellite imagery and nothing drawn over it. Labels would make the
 * imagery easier to read and harder to measure, so they are left off.
 */
export function satelliteStyle(key: string) {
  return {
    version: 8 as const,
    sources: {
      satellite: {
        type: 'raster' as const,
        tiles: [`https://api.maptiler.com/tiles/satellite-v2/{z}/{x}/{y}.jpg?key=${encodeURIComponent(key)}`],
        tileSize: 512,
        maxzoom: MAPTILER_SATELLITE_MAX_ZOOM,
        attribution: MAPTILER_ATTRIBUTION,
      },
    },
    layers: [{ id: 'satellite', type: 'raster' as const, source: 'satellite' }],
  };
}

type Unknown = Record<string, unknown>;

function asRecord(value: unknown): Unknown | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Unknown) : null;
}

function readString(source: Unknown | null, key: string): string | null {
  const value = source?.[key];
  return typeof value === 'string' && value.trim() ? value : null;
}

function readBbox(value: unknown): [number, number, number, number] | null {
  if (!Array.isArray(value) || value.length < 4) return null;
  const numbers = value.slice(0, 4).map((item) => Number(item));
  return numbers.every((item) => Number.isFinite(item)) ? (numbers as [number, number, number, number]) : null;
}

/**
 * MapTiler's geocoder answers in GeoJSON. Anything that is not a point with a usable label is
 * dropped rather than guessed at.
 */
export function parseGeocodingResponse(payload: unknown): AddressResult[] {
  const root = asRecord(payload);
  const features = root?.features;
  if (!Array.isArray(features)) return [];

  const results: AddressResult[] = [];
  features.forEach((raw, index) => {
    const feature = asRecord(raw);
    const geometry = asRecord(feature?.geometry);
    const coordinates = geometry?.coordinates;
    if (!Array.isArray(coordinates) || coordinates.length < 2) return;
    const lng = Number(coordinates[0]);
    const lat = Number(coordinates[1]);
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) return;

    const properties = asRecord(feature?.properties);
    const label = readString(properties, 'place_name') ?? readString(properties, 'text') ?? `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
    const placeTypes = properties?.place_type;
    const kind = Array.isArray(placeTypes) && typeof placeTypes[0] === 'string' ? placeTypes[0] : 'address';

    results.push({
      id: readString(properties, 'id') ?? `${index}:${lat}:${lng}`,
      label,
      lng,
      lat,
      bbox: readBbox(feature?.bbox) ?? readBbox(properties?.bbox),
      kind,
    });
  });
  return results;
}

export type SearchOptions = {
  key?: string | null;
  signal?: AbortSignal;
  limit?: number;
  /** ISO 3166-1 alpha-2, to keep results in the country the work is in. */
  country?: string;
};

export async function searchAddress(query: string, options: SearchOptions = {}): Promise<AddressResult[]> {
  const key = options.key ?? configuredMapTilerKey();
  if (!key) {
    throw new MapTilerError('NOT_CONFIGURED', 'No MapTiler key is configured, so address search is unavailable.');
  }
  const trimmed = query.trim();
  if (trimmed.length < 3) return [];

  const params = new URLSearchParams({
    key,
    limit: String(options.limit ?? 6),
    language: 'en',
    autocomplete: 'false',
  });
  if (options.country) params.set('country', options.country);

  const url = `https://api.maptiler.com/geocoding/${encodeURIComponent(trimmed)}.json?${params.toString()}`;
  let response: Response;
  try {
    response = await fetch(url, { signal: options.signal });
  } catch (caught) {
    if (caught instanceof DOMException && caught.name === 'AbortError') throw caught;
    throw new MapTilerError('HTTP', `Address search could not reach MapTiler: ${caught instanceof Error ? caught.message : String(caught)}`);
  }
  if (!response.ok) {
    throw new MapTilerError('HTTP', `Address search was refused by MapTiler (${response.status}).`);
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new MapTilerError('PARSE', 'Address search returned something that is not JSON.');
  }
  return parseGeocodingResponse(payload);
}
