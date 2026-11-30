// Lightweight GFS rain/cloud cells for the future half of the timeline.
//
// The national wind grid is coarse (5 degrees), so these are deliberately
// broad screening blobs, not radar-identical cells: rain uses GFS hourly
// precipitation, while high-CAPE areas without rain become cloud cells.

import type { BlendedSampler } from './grid';

const STEP_DEG = 1.25;
const RAIN_MIN_MMH = 0.12;
const CLOUD_CAPE_MIN = 2500;
const MAX_CELLS = 900;

export interface ForecastCellProps {
  kind: 'rain' | 'cloud';
  /** 0..1, drives colour and radius in MapView. */
  intensity: number;
  /** mm/h at the sampled point. */
  precip: number;
  /** J/kg at the sampled point. */
  cape: number;
}

const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x));

/**
 * Build a GeoJSON point collection from the GFS precipitation/CAPE field at
 * time `t`. Sampling on a 1-degree lattice is cheap enough to run while the
 * timeline plays, and it keeps the cells visibly tied to the forecast field.
 */
export function buildForecastCells(sampler: BlendedSampler, t: number, stepDeg = STEP_DEG): GeoJSON.FeatureCollection {
  const b = sampler.bounds;
  const features: GeoJSON.Feature[] = [];
  const firstLat = Math.ceil(b.south / stepDeg) * stepDeg;
  const firstLon = Math.ceil(b.west / stepDeg) * stepDeg;

  for (let lat = firstLat; lat <= b.north + 1e-9; lat += stepDeg) {
    for (let lon = firstLon; lon <= b.east + 1e-9; lon += stepDeg) {
      const s = sampler.sample(lat, lon, t, '10m');
      if (!s) continue;
      const precip = Number.isFinite(s.precip) ? Math.max(0, s.precip) : 0;
      const cape = Number.isFinite(s.cape) ? Math.max(0, s.cape) : 0;
      const rain = precip >= RAIN_MIN_MMH;
      const cloud = cape >= CLOUD_CAPE_MIN;
      if (!rain && !cloud) continue;
      const intensity = clamp(Math.max(precip / 4, cape / 4000), 0.12, 1);
      features.push({
        type: 'Feature',
        properties: {
          kind: rain ? 'rain' : 'cloud',
          intensity,
          precip,
          cape,
        } satisfies ForecastCellProps,
        geometry: { type: 'Point', coordinates: [lon, lat] },
      });
    }
  }

  // Heaviest cells last so they paint on top when MapLibre draws the layer.
  features.sort((a, b) => Number(a.properties?.intensity ?? 0) - Number(b.properties?.intensity ?? 0));
  return { type: 'FeatureCollection', features: features.slice(-MAX_CELLS) };
}
