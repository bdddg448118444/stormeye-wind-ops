// Lightweight 3-model plume ensemble: NOAA GFS (the existing particle cloud)
// plus ECMWF IFS and CMC GEM centroid tracks flown at the same altitude
// profile, with cross-model spread and a plain confidence grade.
//
// Quota: the ECMWF and GEM grids are an on-demand 11 x 7 = 77-node cube over
// 20-54N / 126-54W (~5.7 x 7.2 deg) plus a 3 x 3 = 9-node source micro-grid
// so frontal boundaries near the release are never smeared across 1,200 km
// cells. With 8 hourly variables (<= 10 vars = 1x weight), enabling the check
// costs 86 calls per model per 6 h cycle on Open-Meteo's free tier.
import { buildAxes, microAxes, type LevelKey, type WindGrid } from './grid';
import { advect, distanceM, type LatLon } from './geo';
import { parseGfsResponse } from './openMeteo';
import { positionAt, type TrackPoint, type Vec } from './trajectory';
import { normDeg } from './wind';

export type EnsembleModelId = 'gfs' | 'ecmwf' | 'gem';
/** Members fetched by this module; GFS comes from the existing plume cube. */
export type ExtraEnsembleModelId = Exclude<EnsembleModelId, 'gfs'>;

export const ENSEMBLE_MODELS: readonly EnsembleModelId[] = ['gfs', 'ecmwf', 'gem'];

/** 11 x 7 = 77 node cube over 20-54N / 126-54W (~5.7 x 7.2 deg spacing). */
export const ENSEMBLE_GRID = { south: 20, north: 54, ny: 7, west: -126, east: -54, nx: 11 } as const;

export function ensembleAxes() {
  const g = ENSEMBLE_GRID;
  return buildAxes(g.south, g.north, g.ny, g.west, g.east, g.nx);
}

/** 3 x 3 = 9 node source micro-grid (+/-1.5 deg) so local fronts stay sharp. */
export function ensembleMicroAxes(source: LatLon) {
  return microAxes(source.lat, source.lon, 1.5, 1.5);
}

export const ECMWF_ENDPOINT = 'https://api.open-meteo.com/v1/ecmwf';
export const GEM_ENDPOINT = 'https://api.open-meteo.com/v1/gem';

/** ECMWF IFS has no 80 m wind; its 100 m wind fills the 80 m slot. */
export const ECMWF_HOURLY = [
  'wind_speed_10m',
  'wind_direction_10m',
  'wind_speed_100m',
  'wind_direction_100m',
  'wind_speed_850hPa',
  'wind_direction_850hPa',
  'wind_speed_500hPa',
  'wind_direction_500hPa',
] as const;

export const GEM_HOURLY = [
  'wind_speed_10m',
  'wind_direction_10m',
  'wind_speed_80m',
  'wind_direction_80m',
  'wind_speed_850hPa',
  'wind_direction_850hPa',
  'wind_speed_500hPa',
  'wind_direction_500hPa',
] as const;

const ENDPOINTS: Record<ExtraEnsembleModelId, { endpoint: string; hourly: readonly string[] }> = {
  ecmwf: { endpoint: ECMWF_ENDPOINT, hourly: ECMWF_HOURLY },
  gem: { endpoint: GEM_ENDPOINT, hourly: GEM_HOURLY },
};

export interface EnsembleUrlOptions {
  pastHours?: number;
  forecastHours?: number;
}

/** Open-Meteo multi-point URL for one non-GFS ensemble member. */
export function buildEnsembleUrl(
  model: ExtraEnsembleModelId,
  pts: { lat: number; lon: number }[],
  opts: EnsembleUrlOptions = {},
): string {
  const { endpoint, hourly } = ENDPOINTS[model];
  const lat = pts.map((p) => p.lat).join(',');
  const lon = pts.map((p) => p.lon).join(',');
  const pastHours = opts.pastHours ?? 168;
  const forecastHours = opts.forecastHours ?? 168;
  return (
    `${endpoint}?latitude=${lat}&longitude=${lon}` +
    `&hourly=${hourly.join(',')}` +
    `&past_hours=${pastHours}&forecast_hours=${forecastHours}&wind_speed_unit=mph`
  );
}

interface OMLocationLike {
  hourly?: Record<string, unknown>;
  [k: string]: unknown;
}

/**
 * Parse an ECMWF or GEM response (array for several points, object for one)
 * requested in `gridPoints(lats, lons)` order into a standard WindGrid.
 * ECMWF's 100 m wind is mapped into the '80m' slot; the '250' level (not
 * requested) and the non-wind fields stay NaN.
 */
export function parseEnsembleResponse(model: ExtraEnsembleModelId, json: unknown, lats: number[], lons: number[]): WindGrid {
  if (model !== 'ecmwf' || !json || typeof json !== 'object') return parseGfsResponse(json, lats, lons);
  const remap = (loc: OMLocationLike): OMLocationLike => {
    const h = loc?.hourly;
    if (!h) return loc;
    return {
      ...loc,
      hourly: { ...h, wind_speed_80m: h.wind_speed_100m, wind_direction_80m: h.wind_direction_100m },
    };
  };
  const mapped = Array.isArray(json) ? (json as OMLocationLike[]).map(remap) : remap(json as OMLocationLike);
  return parseGfsResponse(mapped, lats, lons);
}

// ---------------------------------------------------------------------------
// Altitude-matched centroid advection

export interface EnsembleTrackOptions {
  source: LatLon;
  startMs: number;
  maxHours: number;
  /** Wind (m/s) at a level, point and time; null when outside the data. */
  wind: (level: LevelKey, lat: number, lon: number, t: number) => Vec | null;
  /** Centroid altitude (m AGL) at a fractional hour since startMs. */
  altitudeAtHour: (hour: number) => number;
  /** Last time the wind field covers; later steps hold the last wind and are flagged. */
  windEndMs?: number;
  /** Integration sub-step, minutes (default 20). */
  stepMin?: number;
}

const HOUR_MS = 3_600_000;

function mixVec(a: Vec | null, b: Vec | null, w: number): Vec | null {
  if (!a) return b;
  if (!b) return a;
  const t = Math.min(1, Math.max(0, w));
  return { u: a.u * (1 - t) + b.u * t, v: a.v * (1 - t) + b.v * t };
}

/**
 * Wind at altitude z (m AGL) with the same 10m <-> 80m <-> 850 <-> 500 (<-> 250)
 * vertical blend as dispersion.ts. A missing level (e.g. 250 hPa on ECMWF/GEM)
 * falls back to its neighbour.
 */
export function windAtAltitude(
  sample: EnsembleTrackOptions['wind'],
  z: number,
  lat: number,
  lon: number,
  t: number,
): Vec | null {
  if (z <= 80) return mixVec(sample('10m', lat, lon, t), sample('80m', lat, lon, t), (z - 10) / 70);
  if (z <= 1500) return mixVec(sample('80m', lat, lon, t), sample('850', lat, lon, t), (z - 80) / 1420);
  if (z <= 5500) return mixVec(sample('850', lat, lon, t), sample('500', lat, lon, t), (z - 1500) / 4000);
  return mixVec(sample('500', lat, lon, t), sample('250', lat, lon, t), (z - 5500) / 4500);
}

function makePoint(p: LatLon, t: number, t0: number, m: Vec, extrapolated: boolean): TrackPoint {
  const speedMs = Math.hypot(m.u, m.v);
  return {
    lat: p.lat,
    lon: p.lon,
    t,
    leadH: Math.round(((t - t0) / HOUR_MS) * 1000) / 1000,
    u: m.u,
    v: m.v,
    speedMs,
    headingDeg: speedMs > 1e-6 ? normDeg((Math.atan2(m.u, m.v) * 180) / Math.PI) : 0,
    extrapolated,
  };
}

/**
 * One centroid track from startMs through maxHours (RK2 midpoint, 20-min
 * sub-steps), flown at `altitudeAtHour` so every member samples the same
 * elevation profile as the GFS particle cloud. Hourly points incl. hour 0.
 */
export function computeEnsembleTrack(opts: EnsembleTrackOptions): TrackPoint[] {
  const t0 = opts.startMs;
  const hours = Math.max(0, Math.floor(opts.maxHours));
  const stepsPerHour = Math.max(1, Math.round(60 / (opts.stepMin ?? 20)));
  const dt = HOUR_MS / stepsPerHour;
  const dtSec = dt / 1000;
  const windEnd = opts.windEndMs ?? Infinity;

  const motion = (p: LatLon, t: number): Vec | null => {
    if (t > windEnd) return null;
    return windAtAltitude(opts.wind, opts.altitudeAtHour((t - t0) / HOUR_MS), p.lat, p.lon, t);
  };

  let pos: LatLon = { lat: opts.source.lat, lon: opts.source.lon };
  let t = t0;
  let last: Vec = motion(pos, t) ?? { u: 0, v: 0 };
  const pts: TrackPoint[] = [makePoint(pos, t, t0, last, false)];
  for (let h = 1; h <= hours; h++) {
    let extrapolated = false;
    for (let s = 0; s < stepsPerHour; s++) {
      const k1 = motion(pos, t);
      if (!k1) extrapolated = true;
      const v1 = k1 ?? last;
      const mid = advect(pos, v1.u, v1.v, dtSec / 2);
      const k2 = motion(mid, t + dt / 2);
      if (!k2) extrapolated = true;
      const v2 = k2 ?? v1;
      pos = advect(pos, v2.u, v2.v, dtSec);
      t += dt;
      last = v2;
    }
    pts.push(makePoint(pos, t, t0, motion(pos, t) ?? last, extrapolated));
  }
  return pts;
}

// ---------------------------------------------------------------------------
// Cross-model spread, confidence and map layers

export const ENSEMBLE_STYLE: Record<EnsembleModelId, { color: string; label: string }> = {
  gfs: { color: '#f472b6', label: 'NOAA GFS' },
  ecmwf: { color: '#f59e0b', label: 'ECMWF IFS' },
  gem: { color: '#38bdf8', label: 'CMC GEM' },
};

/** D1 / D2 / D3 / D5 / D7 waypoint hours (matches PLUME_DAY_HOURS). */
export const ENSEMBLE_DAY_HOURS = [24, 48, 72, 120, 168] as const;

export interface EnsembleMember {
  model: EnsembleModelId;
  /** Hourly centroid track; track[0] is the release point at hour 0. */
  track: TrackPoint[];
}

export type EnsembleConfidence = 'high' | 'moderate' | 'low';

export interface EnsembleSpreadAt {
  hour: number;
  t: number;
  positions: { model: EnsembleModelId; lat: number; lon: number; extrapolated: boolean }[];
  /** Plain lat/lon mean of the member positions. */
  centroid: LatLon;
  /** Largest pairwise separation between members, km. */
  maxSpreadKm: number;
  /** Mean member distance from the multi-model centroid, km. */
  meanSpreadKm: number;
  /** Distance travelled by the multi-model centroid from the release point, km. */
  driftKm: number;
  confidence: EnsembleConfidence;
}

/** Confidence from spread relative to how far the plume has drifted. */
export function ensembleConfidence(maxSpreadKm: number, driftKm: number): EnsembleConfidence {
  if (maxSpreadKm <= Math.max(80, 0.25 * driftKm)) return 'high';
  if (maxSpreadKm <= Math.max(200, 0.55 * driftKm)) return 'moderate';
  return 'low';
}

/** Spread of the members at `hour` after release; null with fewer than two usable members. */
export function summarizeEnsembleAt(members: readonly EnsembleMember[], hour: number): EnsembleSpreadAt | null {
  const usable = members.filter((m) => m.track.length > 0);
  if (usable.length < 2) return null;
  const origin = usable[0].track[0];
  const t = origin.t + hour * HOUR_MS;
  const positions: EnsembleSpreadAt['positions'] = [];
  for (const m of usable) {
    const p = positionAt(m.track, t);
    if (p) positions.push({ model: m.model, lat: p.lat, lon: p.lon, extrapolated: p.extrapolated });
  }
  if (positions.length < 2) return null;
  const centroid: LatLon = {
    lat: positions.reduce((s, p) => s + p.lat, 0) / positions.length,
    lon: positions.reduce((s, p) => s + p.lon, 0) / positions.length,
  };
  let maxM = 0;
  for (let i = 0; i < positions.length; i++) {
    for (let j = i + 1; j < positions.length; j++) maxM = Math.max(maxM, distanceM(positions[i], positions[j]));
  }
  const meanM = positions.reduce((s, p) => s + distanceM(p, centroid), 0) / positions.length;
  const maxSpreadKm = maxM / 1000;
  const driftKm = distanceM(origin, centroid) / 1000;
  return {
    hour,
    t,
    positions,
    centroid,
    maxSpreadKm,
    meanSpreadKm: meanM / 1000,
    driftKm,
    confidence: ensembleConfidence(maxSpreadKm, driftKm),
  };
}

/**
 * Map layer for the non-GFS members (GFS is already drawn by the plume
 * layers): one `ensemble-track` LineString per member — split into `past` and
 * `forecast` segments when `splitAtMs` falls inside the track — plus
 * `ensemble-wp` Points at D1/D2/D3/D5/D7.
 */
export function buildEnsembleGeoJson(members: readonly EnsembleMember[], splitAtMs?: number): GeoJSON.FeatureCollection {
  const features: GeoJSON.Feature[] = [];
  for (const m of members) {
    if (m.model === 'gfs' || m.track.length < 2) continue;
    const { label, color } = ENSEMBLE_STYLE[m.model];
    const props = { kind: 'ensemble-track', model: m.model, label, color };
    const track = m.track;
    const line = (coords: number[][], segment: 'past' | 'forecast' | 'all'): void => {
      if (coords.length < 2) return;
      features.push({
        type: 'Feature',
        properties: { ...props, segment },
        geometry: { type: 'LineString', coordinates: coords },
      });
    };
    const t0 = track[0].t;
    const tEnd = track[track.length - 1].t;
    if (splitAtMs === undefined || splitAtMs <= t0 || splitAtMs >= tEnd) {
      const segment = splitAtMs === undefined ? 'all' : splitAtMs >= tEnd ? 'past' : 'forecast';
      line(track.map((p) => [p.lon, p.lat]), segment);
    } else {
      const mid = positionAt(track, splitAtMs);
      const past = track.filter((p) => p.t < splitAtMs).map((p) => [p.lon, p.lat]);
      const fwd: number[][] = [];
      if (mid) {
        past.push([mid.lon, mid.lat]);
        fwd.push([mid.lon, mid.lat]);
      }
      for (const p of track) if (p.t > splitAtMs) fwd.push([p.lon, p.lat]);
      line(past, 'past');
      line(fwd, 'forecast');
    }
    for (const h of ENSEMBLE_DAY_HOURS) {
      const p = track.find((q) => Math.abs(q.leadH - h) < 1e-6);
      if (!p) continue;
      features.push({
        type: 'Feature',
        properties: {
          kind: 'ensemble-wp',
          model: m.model,
          label,
          color,
          hour: h,
          day: `D${h / 24}`,
          extrapolated: p.extrapolated,
        },
        geometry: { type: 'Point', coordinates: [p.lon, p.lat] },
      });
    }
  }
  return { type: 'FeatureCollection', features };
}
