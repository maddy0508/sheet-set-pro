import { describe, expect, it } from 'vitest';
import {
  MapTilerError,
  configuredMapTilerKey,
  isMapTilerConfigured,
  parseGeocodingResponse,
  satelliteStyle,
  searchAddress,
} from '@/data/mapTiler';

/** A trimmed copy of a real MapTiler geocoding answer, so the parser is tested on the real shape. */
const GEOCODING_FIXTURE = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      bbox: [144.27, -36.77, 144.29, -36.75],
      geometry: { type: 'Point', coordinates: [144.2794, -36.757] },
      properties: {
        id: 'address.123',
        text: '12 View Street',
        place_name: '12 View Street, Bendigo, Victoria, 3550, Australia',
        place_type: ['address'],
      },
    },
    {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [144.28, -36.76] },
      properties: { text: 'View Street', place_type: ['road'] },
    },
    {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [] },
      properties: { place_name: 'Broken geometry' },
    },
  ],
};

describe('MapTiler configuration', () => {
  it('reports that no key is configured in the test environment', () => {
    expect(configuredMapTilerKey()).toBeNull();
    expect(isMapTilerConfigured()).toBe(false);
  });

  it('builds a raster-only style that carries the attribution and the key', () => {
    const style = satelliteStyle('public-key');
    const source = style.sources.satellite;
    expect(source.type).toBe('raster');
    expect(source.tileSize).toBe(512);
    expect(source.maxzoom).toBe(20);
    expect(source.tiles[0]).toContain('key=public-key');
    expect(source.attribution).toContain('MapTiler');
    expect(style.layers).toHaveLength(1);
  });

  it('does not put a key in the layer definition', () => {
    const style = satelliteStyle('public-key');
    expect(JSON.stringify(style.layers)).not.toContain('public-key');
  });
});

describe('geocoding response', () => {
  it('reads the label, the point and the box', () => {
    const results = parseGeocodingResponse(GEOCODING_FIXTURE);
    expect(results).toHaveLength(2);
    expect(results[0]).toEqual({
      id: 'address.123',
      label: '12 View Street, Bendigo, Victoria, 3550, Australia',
      lng: 144.2794,
      lat: -36.757,
      bbox: [144.27, -36.77, 144.29, -36.75],
      kind: 'address',
    });
  });

  it('falls back to the short text when there is no full place name', () => {
    expect(parseGeocodingResponse(GEOCODING_FIXTURE)[1].label).toBe('View Street');
    expect(parseGeocodingResponse(GEOCODING_FIXTURE)[1].bbox).toBeNull();
  });

  it('drops a feature whose coordinates are unusable rather than guessing a position', () => {
    expect(parseGeocodingResponse(GEOCODING_FIXTURE).map((result) => result.label)).not.toContain('Broken geometry');
  });

  it('answers with nothing for a payload that is not a feature collection', () => {
    expect(parseGeocodingResponse(null)).toEqual([]);
    expect(parseGeocodingResponse({})).toEqual([]);
    expect(parseGeocodingResponse({ features: 'nope' })).toEqual([]);
  });
});

describe('address search without a key', () => {
  it('refuses rather than returning invented places', async () => {
    await expect(searchAddress('12 View Street Bendigo', { key: null })).rejects.toBeInstanceOf(MapTilerError);
  });

  it('does not call the network for a query that is too short to mean anything', async () => {
    await expect(searchAddress('ab', { key: 'public-key' })).resolves.toEqual([]);
  });
});
