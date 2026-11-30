// US state label points: an in-memory point FeatureCollection derived from the
// bundled `public/us-states.geojson` boundaries. Pure logic, no DOM / fetch.

export interface StateProps {
  name: string;
  abbr: string;
}

/**
 * Hand-placed visual label centres [lon, lat] for states whose area centroid
 * sits badly (peninsulas, panhandles, island chains, odd shapes).
 */
export const LABEL_OVERRIDES: Readonly<Record<string, [number, number]>> = {
  AK: [-152.5, 64.2],
  CA: [-119.6, 37.2],
  DC: [-77.02, 38.9],
  FL: [-81.6, 28.2],
  HI: [-155.5, 19.7],
  ID: [-114.6, 43.9],
  KY: [-85.3, 37.5],
  LA: [-92.4, 31.0],
  MA: [-71.9, 42.35],
  MD: [-76.8, 39.15],
  MI: [-84.7, 43.6],
  MN: [-94.3, 46.3],
  NC: [-79.4, 35.55],
  NY: [-75.4, 42.9],
  OK: [-97.4, 35.5],
  TX: [-99.3, 31.3],
  VA: [-78.6, 37.6],
  WV: [-80.6, 38.65],
};

type Ring = number[][];

/** Signed planar area and centroid of a closed lon/lat ring (shoelace). */
function ringStats(ring: Ring): { area: number; cx: number; cy: number } {
  let a = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [x0, y0] = ring[j];
    const [x1, y1] = ring[i];
    const f = x0 * y1 - x1 * y0;
    a += f;
    cx += (x0 + x1) * f;
    cy += (y0 + y1) * f;
  }
  a /= 2;
  if (a === 0) {
    // Degenerate ring: fall back to the vertex mean.
    const n = ring.length || 1;
    return { area: 0, cx: ring.reduce((s, p) => s + p[0], 0) / n, cy: ring.reduce((s, p) => s + p[1], 0) / n };
  }
  return { area: a, cx: cx / (6 * a), cy: cy / (6 * a) };
}

/** Area centroid [lon, lat] of the largest outer ring of a (Multi)Polygon. */
export function largestPartCentroid(geom: GeoJSON.Geometry): [number, number] | null {
  let outers: Ring[] = [];
  if (geom.type === 'Polygon') outers = [geom.coordinates[0]];
  else if (geom.type === 'MultiPolygon') outers = geom.coordinates.map((p) => p[0]);
  let best: { area: number; cx: number; cy: number } | null = null;
  for (const r of outers) {
    if (!r || r.length < 3) continue;
    const s = ringStats(r);
    if (!best || Math.abs(s.area) > Math.abs(best.area)) best = s;
  }
  return best ? [best.cx, best.cy] : null;
}

/** One label point per state: a hand-placed override if known, else the largest part's centroid. */
export function stateLabelPoints(states: GeoJSON.FeatureCollection): GeoJSON.FeatureCollection<GeoJSON.Point, StateProps> {
  const features: GeoJSON.Feature<GeoJSON.Point, StateProps>[] = [];
  for (const f of states.features) {
    const pr = (f.properties ?? {}) as Partial<StateProps>;
    if (!pr.name || !pr.abbr || !f.geometry) continue;
    const at = LABEL_OVERRIDES[pr.abbr] ?? largestPartCentroid(f.geometry);
    if (!at) continue;
    features.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [at[0], at[1]] },
      properties: { name: pr.name, abbr: pr.abbr },
    });
  }
  return { type: 'FeatureCollection', features };
}

/** True when `data` looks like the bundled state-boundary FeatureCollection. */
export function isStatesCollection(data: unknown): data is GeoJSON.FeatureCollection {
  const d = data as GeoJSON.FeatureCollection | null;
  return !!d && d.type === 'FeatureCollection' && Array.isArray(d.features);
}
