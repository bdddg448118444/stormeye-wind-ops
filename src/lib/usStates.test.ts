import { describe, expect, it } from 'vitest';
import statesRaw from '../../public/us-states.geojson?raw';
import { isStatesCollection, LABEL_OVERRIDES, largestPartCentroid, stateLabelPoints } from './usStates';

const states = JSON.parse(statesRaw) as GeoJSON.FeatureCollection;

function inRing(x: number, y: number, ring: number[][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function inGeometry(x: number, y: number, g: GeoJSON.Geometry): boolean {
  const polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
  return polys.some((p) => inRing(x, y, p[0]) && !p.slice(1).some((h) => inRing(x, y, h)));
}

describe('bundled us-states.geojson', () => {
  it('has all 50 states + DC + PR with name/abbr', () => {
    expect(isStatesCollection(states)).toBe(true);
    expect(states.features).toHaveLength(52);
    const abbrs = new Set(states.features.map((f) => f.properties?.abbr));
    expect(abbrs.size).toBe(52);
    for (const a of ['IA', 'NE', 'IL', 'IN', 'OH', 'DC', 'PR', 'AK', 'HI']) expect(abbrs.has(a)).toBe(true);
    for (const f of states.features) {
      expect(f.properties?.name).toMatch(/^[A-Z]/);
      expect(f.properties?.abbr).toMatch(/^[A-Z]{2}$/);
      expect(['Polygon', 'MultiPolygon']).toContain(f.geometry.type);
    }
  });
});

describe('stateLabelPoints', () => {
  const pts = stateLabelPoints(states);

  it('emits one label point per state', () => {
    expect(pts.features).toHaveLength(52);
    expect(pts.features.find((f) => f.properties.abbr === 'IA')?.properties.name).toBe('Iowa');
  });

  it('places every label inside its own state', () => {
    const byAbbr = new Map(states.features.map((f) => [f.properties?.abbr as string, f.geometry]));
    for (const p of pts.features) {
      const [x, y] = p.geometry.coordinates;
      expect(inGeometry(x, y, byAbbr.get(p.properties.abbr)!), `${p.properties.abbr} label at ${x},${y}`).toBe(true);
    }
  });

  it('uses hand-placed overrides for tricky states', () => {
    for (const abbr of ['FL', 'MI', 'LA', 'HI', 'AK', 'MD', 'ID', 'CA', 'NY', 'VA']) {
      const p = pts.features.find((f) => f.properties.abbr === abbr)!;
      expect(p.geometry.coordinates).toEqual(LABEL_OVERRIDES[abbr]);
    }
  });

  it('skips features without name/abbr or geometry', () => {
    const fc: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: [
        { type: 'Feature', properties: { name: 'X' }, geometry: { type: 'Point', coordinates: [0, 0] } },
        { type: 'Feature', properties: { name: 'Box', abbr: 'BX' }, geometry: { type: 'Polygon', coordinates: [[[0, 0], [4, 0], [4, 2], [0, 2], [0, 0]]] } },
      ],
    };
    const out = stateLabelPoints(fc);
    expect(out.features).toHaveLength(1);
    expect(out.features[0].geometry.coordinates[0]).toBeCloseTo(2);
    expect(out.features[0].geometry.coordinates[1]).toBeCloseTo(1);
  });
});

describe('largestPartCentroid', () => {
  it('picks the largest polygon of a MultiPolygon', () => {
    const c = largestPartCentroid({
      type: 'MultiPolygon',
      coordinates: [
        [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]],
        [[[10, 10], [20, 10], [20, 20], [10, 20], [10, 10]]],
      ],
    });
    expect(c![0]).toBeCloseTo(15);
    expect(c![1]).toBeCloseTo(15);
  });
  it('returns null for non-polygon geometry', () => {
    expect(largestPartCentroid({ type: 'Point', coordinates: [0, 0] })).toBeNull();
  });
});
