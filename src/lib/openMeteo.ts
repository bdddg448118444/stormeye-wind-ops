// Open-Meteo GFS multi-point request builder + parser into a WindGrid.
import { buildAxes, LEVELS, type LevelKey, type WindGrid } from './grid';
import { windToUV } from './wind';

export const GFS_ENDPOINT = 'https://api.open-meteo.com/v1/gfs';
/**
 * GFS runs publish at 00/06/12/18Z and the 10-day run finishes about five hours
 * after the cycle time, so data fetched at `ms` belongs to the cycle that was
 * complete at that moment. Two fetches in the same cycle return identical
 * bytes: one 420-node plume cube per cycle is the quota-correct cadence.
 */
export const GFS_CYCLE_MS = 6 * 3_600_000;
export const GFS_PUBLISH_LAG_MS = 5 * 3_600_000;

/** Index of the GFS run that is fully published at `ms`. Cycle 0 = 00Z. */
export function gfsCycleIndex(ms: number): number {
  return Math.floor((ms - GFS_PUBLISH_LAG_MS) / GFS_CYCLE_MS);
}

/** True while cached data saved at `savedAt` still belongs to the current run. */
export function sameGfsCycle(savedAt: number, now: number): boolean {
  return gfsCycleIndex(savedAt) === gfsCycleIndex(now);
}

export const GFS_HOURLY = [
  'wind_speed_10m',
  'wind_direction_10m',
  'wind_gusts_10m',
  'wind_speed_80m',
  'wind_direction_80m',
  'wind_speed_850hPa',
  'wind_direction_850hPa',
  'wind_speed_500hPa',
  'wind_direction_500hPa',
  'wind_speed_250hPa',
  'wind_direction_250hPa',
  'pressure_msl',
  'precipitation',
  'cape',
] as const;

/**
 * Plume subset for the 10-day grid: wind at all 5 altitude levels, PBL depth
 * for the mixing lid, precipitation for below-cloud wet scavenging, plus
 * shortwave radiation and cloud cover (Pasquill stability) and the 850 hPa
 * vertical velocity (synoptic rise / subsidence), plus snowfall (cm/h) so
 * falling snow can scavenge fine aerosol more efficiently than rain.
 * 16 variables = 1.6x Open-Meteo weight per location.
 */
export const PLUME_GFS_HOURLY = [
  'wind_speed_10m',
  'wind_direction_10m',
  'wind_speed_80m',
  'wind_direction_80m',
  'wind_speed_850hPa',
  'wind_direction_850hPa',
  'wind_speed_500hPa',
  'wind_direction_500hPa',
  'wind_speed_250hPa',
  'wind_direction_250hPa',
  'boundary_layer_height',
  'precipitation',
  'shortwave_radiation',
  'cloud_cover',
  'vertical_velocity_850hPa',
  'snowfall',
] as const;

const LEVEL_VARS: Record<LevelKey, [string, string]> = {
  '10m': ['wind_speed_10m', 'wind_direction_10m'],
  '80m': ['wind_speed_80m', 'wind_direction_80m'],
  '850': ['wind_speed_850hPa', 'wind_direction_850hPa'],
  '500': ['wind_speed_500hPa', 'wind_direction_500hPa'],
  '250': ['wind_speed_250hPa', 'wind_direction_250hPa'],
};

/** National CONUS grid: 11 x 7 = 77 points. */
export const CONUS_GRID = { south: 24, north: 50, ny: 7, west: -125, east: -66, nx: 11 } as const;

/**
 * Wide North America plume wind grid: 18 x 11 = 198 nodes (~4.9deg by 4.6deg)
 * over 14-60N / 134-50W: Mexico, the Gulf of Mexico, southern Canada and the
 * western Atlantic, so Day 3-7 drift keeps sampling real GFS wind instead of
 * holding the last wind at the CONUS edge.
 *
 * Quota: 16 hourly variables cost 1.6x per location, so a cold `?plume=1`
 * load is 198 x 1.6 = 317 (cube) + 25 x 1.6 = 40 (micro) + 77 x 1.4 = 108
 * (HUD, 14 vars) = 465 weighted calls, under Open-Meteo's 600 weighted
 * calls/min free-tier cap. The ECMWF + GEM check (86 + 86) loads on demand.
 */
export const PLUME_GRID = { south: 14, north: 60, ny: 11, west: -134, east: -50, nx: 18 } as const;

export function plumeAxes() {
  const g = PLUME_GRID;
  return buildAxes(g.south, g.north, g.ny, g.west, g.east, g.nx);
}


/** True when a point sits inside the CONUS wind grid the plume model samples. */
export function insideConusGrid(lat: number, lon: number): boolean {
  const c = CONUS_GRID;
  return lat >= c.south && lat <= c.north && lon >= c.west && lon <= c.east;
}

export function conusAxes() {
  const c = CONUS_GRID;
  return buildAxes(c.south, c.north, c.ny, c.west, c.east, c.nx);
}

/** Row-major point list (south row first, west to east) for a pair of axes. */
export function gridPoints(lats: number[], lons: number[]): { lat: number; lon: number }[] {
  const pts: { lat: number; lon: number }[] = [];
  for (const lat of lats) for (const lon of lons) pts.push({ lat, lon });
  return pts;
}

export interface GfsUrlOptions {
  pastHours?: number;
  forecastHours?: number;
  hourly?: readonly string[];
}

export function buildGfsUrl(lats: number[], lons: number[], opts: GfsUrlOptions = {}): string {
  const pts = gridPoints(lats, lons);
  return buildGfsUrlForPoints(pts, opts);
}

/** Build an Open-Meteo GFS URL for an explicit point list (used by row-chunked fetches). */
export function buildGfsUrlForPoints(pts: { lat: number; lon: number }[], opts: GfsUrlOptions = {}): string {
  const lat = pts.map((p) => p.lat).join(',');
  const lon = pts.map((p) => p.lon).join(',');
  const pastHours = opts.pastHours ?? 2;
  const forecastHours = opts.forecastHours ?? 24;
  const hourly = opts.hourly ?? GFS_HOURLY;
  return (
    `${GFS_ENDPOINT}?latitude=${lat}&longitude=${lon}` +
    `&hourly=${hourly.join(',')}` +
    `&past_hours=${pastHours}&forecast_hours=${forecastHours}&wind_speed_unit=mph`
  );
}

/**
 * Split a grid's row-major point list into small chunks (default <= 15 pts) so
 * Open-Meteo serves each batch in ~0.3-3s instead of timing out on a single
 * 77-point request. Concatenating chunk responses preserves `gridPoints` order.
 */
export function chunkGridPoints(lats: number[], lons: number[], maxPoints = 15): { lat: number; lon: number }[][] {
  const pts = gridPoints(lats, lons);
  const size = Math.max(1, Math.round(maxPoints));
  const chunks: { lat: number; lon: number }[][] = [];
  for (let i = 0; i < pts.length; i += size) chunks.push(pts.slice(i, i + size));
  return chunks;
}

interface OMLocation {
  utc_offset_seconds?: number;
  hourly?: Record<string, (number | null)[] | string[]>;
  error?: boolean;
  reason?: string;
}

function parseTimes(loc: OMLocation): number[] {
  const raw = (loc.hourly?.time ?? []) as (string | number)[];
  const off = (loc.utc_offset_seconds ?? 0) * 1000;
  return raw.map((t) => (typeof t === 'number' ? t * 1000 : Date.parse(`${t}${/Z|[+-]\d\d:?\d\d$/.test(t) ? '' : 'Z'}`) - off));
}

/**
 * Keep only the hourly steps inside [fromMs, toMs] of a raw Open-Meteo
 * response (array or single object), preserving point order and every other
 * field. Used to archive a release-day slice of the plume cube compactly.
 */
export function trimGfsRaw(json: unknown, fromMs: number, toMs: number): unknown[] {
  const locs = (Array.isArray(json) ? json : [json]) as OMLocation[];
  return locs.map((loc) => {
    const hourly = loc.hourly;
    if (!hourly) return loc;
    const times = parseTimes(loc);
    let i0 = 0;
    while (i0 < times.length && times[i0] < fromMs) i0++;
    let i1 = times.length;
    while (i1 > i0 && times[i1 - 1] > toMs) i1--;
    const out: Record<string, (number | null)[] | string[]> = {};
    for (const [k, arr] of Object.entries(hourly)) out[k] = Array.isArray(arr) ? (arr.slice(i0, i1) as typeof arr) : arr;
    return { ...loc, hourly: out };
  });
}

const num = (x: unknown): number => (typeof x === 'number' && Number.isFinite(x) ? x : NaN);

/**
 * Parse an Open-Meteo response (array for multiple points, object for one)
 * whose points were requested in `gridPoints(lats, lons)` order.
 */
export function parseGfsResponse(json: unknown, lats: number[], lons: number[]): WindGrid {
  if (json && !Array.isArray(json) && (json as OMLocation).error) {
    throw new Error(`Open-Meteo: ${(json as OMLocation).reason ?? 'error'}`);
  }
  const locs = (Array.isArray(json) ? json : [json]) as OMLocation[];
  const nx = lons.length;
  const ny = lats.length;
  const n = nx * ny;
  if (locs.length !== n) throw new Error(`Open-Meteo returned ${locs.length} points, expected ${n}`);
  const times = parseTimes(locs[0]);
  const nt = times.length;
  if (nt === 0) throw new Error('Open-Meteo returned no hourly data');

  const series = () => Array.from({ length: nt }, () => new Float32Array(n).fill(NaN));
  const wind = Object.fromEntries(LEVELS.map((l) => [l, { u: series(), v: series() }])) as WindGrid['wind'];
  const gust = series();
  const pressure = series();
  const precip = series();
  const cape = series();
  const blh = series();
  const shortwave = series();
  const cloudCover = series();
  const w850 = series();
  const snowfall = series();
  const elevation = new Float32Array(n).fill(NaN);
  let hasShortwave = false;
  let hasCloud = false;
  let hasW850 = false;
  let hasSnow = false;
  let hasElevation = false;

  locs.forEach((loc, k) => {
    const h = loc.hourly ?? {};
    for (const level of LEVELS) {
      const [sKey, dKey] = LEVEL_VARS[level];
      const S = h[sKey] ?? [];
      const D = h[dKey] ?? [];
      for (let t = 0; t < nt; t++) {
        const s = num(S[t]);
        const d = num(D[t]);
        if (s === s && d === d) {
          const { u, v } = windToUV(s, d);
          wind[level].u[t][k] = u;
          wind[level].v[t][k] = v;
        }
      }
    }
    const G = h.wind_gusts_10m ?? [];
    const P = h.pressure_msl ?? [];
    const R = h.precipitation ?? [];
    const C = h.cape ?? [];
    const B = h.boundary_layer_height ?? [];
    const SW = h.shortwave_radiation;
    const CC = h.cloud_cover;
    const W = h.vertical_velocity_850hPa;
    const SN = h.snowfall;
    if (SW) hasShortwave = true;
    if (SN) hasSnow = true;
    if (CC) hasCloud = true;
    if (W) hasW850 = true;
    for (let t = 0; t < nt; t++) {
      gust[t][k] = num(G[t]);
      pressure[t][k] = num(P[t]);
      precip[t][k] = num(R[t]);
      cape[t][k] = num(C[t]);
      blh[t][k] = num(B[t]);
      if (SW) shortwave[t][k] = num(SW[t]);
      if (CC) cloudCover[t][k] = num(CC[t]);
      if (W) w850[t][k] = num(W[t]);
      if (SN) snowfall[t][k] = num(SN[t]);
    }
    const elev = num((loc as { elevation?: unknown }).elevation);
    if (elev === elev) {
      elevation[k] = elev;
      hasElevation = true;
    }
  });

  const grid: WindGrid = { lats, lons, nx, ny, times, wind, gust, pressure, precip, cape, blh };
  // Optional plume-only fields: present only when the feed returned them, so
  // HUD grids and older cached cubes keep the "unknown -> neutral" fallbacks.
  if (hasShortwave) grid.shortwave = shortwave;
  if (hasCloud) grid.cloudCover = cloudCover;
  if (hasW850) grid.w850 = w850;
  if (hasSnow) grid.snowfall = snowfall;
  if (hasElevation) grid.elevation = elevation;
  return grid;
}
