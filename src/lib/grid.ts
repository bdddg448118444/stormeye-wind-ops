// Regular lat/lon forecast grids with bilinear (space) + linear (time)
// interpolation, and a priority blend of a high-res micro-grid over the
// national grid.
import { MPH_TO_MS } from './wind';

export const LEVELS = ['10m', '80m', '850', '500', '250'] as const;
export type LevelKey = (typeof LEVELS)[number];

export const LEVEL_INFO: Record<LevelKey, { label: string; short: string; desc: string }> = {
  '10m': { label: '10m Surface', short: '10M', desc: 'Ground winds & gusts' },
  '80m': { label: '80m Boundary', short: '80M', desc: 'Low-level plume / turbine layer' },
  '850': { label: '850 hPa (~5k ft)', short: '850', desc: 'Storm inflow / low-level jet' },
  '500': { label: '500 hPa (~18k ft)', short: '500', desc: 'Storm steering layer' },
  '250': { label: '250 hPa (~34k ft)', short: '250', desc: 'Upper jet stream' },
};

export interface WindGrid {
  /** Ascending latitudes (rows), length ny. */
  lats: number[];
  /** Ascending longitudes (columns), length nx. */
  lons: number[];
  nx: number;
  ny: number;
  /** Epoch ms of each hourly slice, ascending. */
  times: number[];
  /** u/v in mph per level, per time, row-major [j * nx + i]. */
  wind: Record<LevelKey, { u: Float32Array[]; v: Float32Array[] }>;
  gust: Float32Array[];
  pressure: Float32Array[];
  precip: Float32Array[];
  cape: Float32Array[];
  /** PBL depth in metres (plume grid only); NaN where the feed omits it. */
  blh?: Float32Array[];
  /** Global horizontal shortwave radiation, W/m2 (plume grid only). */
  shortwave?: Float32Array[];
  /** Total cloud cover, percent 0..100 (plume grid only). */
  cloudCover?: Float32Array[];
  /** 850 hPa vertical velocity, m/s positive up (plume grid only). */
  w850?: Float32Array[];
  /** Snowfall rate, cm/h of fresh snow (plume grid only; ~10:1 snow-to-liquid). */
  snowfall?: Float32Array[];
  /** Model terrain elevation per node, m above sea level (constant in time). */
  elevation?: Float32Array;
}

export interface Bounds {
  south: number;
  north: number;
  west: number;
  east: number;
}

export function gridBounds(g: Pick<WindGrid, 'lats' | 'lons'>): Bounds {
  return {
    south: g.lats[0],
    north: g.lats[g.lats.length - 1],
    west: g.lons[0],
    east: g.lons[g.lons.length - 1],
  };
}

/** Fractional index of x on an ascending axis, or -1 when outside. */
export function axisIndex(axis: ArrayLike<number>, x: number): number {
  const n = axis.length;
  if (n === 0 || x < axis[0] || x > axis[n - 1]) return -1;
  if (n === 1) return 0;
  // Regular spacing fast path.
  const step = (axis[n - 1] - axis[0]) / (n - 1);
  let k = Math.min(n - 2, Math.floor((x - axis[0]) / step));
  // Guard against slightly irregular axes.
  while (k > 0 && axis[k] > x) k--;
  while (k < n - 2 && axis[k + 1] < x) k++;
  const span = axis[k + 1] - axis[k];
  return k + (span === 0 ? 0 : (x - axis[k]) / span);
}

/** NaN-tolerant bilinear interpolation at fractional (fi, fj). */
export function bilinear(field: ArrayLike<number>, nx: number, ny: number, fi: number, fj: number): number {
  const i0 = Math.min(nx - 1, Math.max(0, Math.floor(fi)));
  const j0 = Math.min(ny - 1, Math.max(0, Math.floor(fj)));
  const i1 = Math.min(nx - 1, i0 + 1);
  const j1 = Math.min(ny - 1, j0 + 1);
  const tx = fi - i0;
  const ty = fj - j0;
  const c00 = field[j0 * nx + i0];
  const c10 = field[j0 * nx + i1];
  const c01 = field[j1 * nx + i0];
  const c11 = field[j1 * nx + i1];
  const w00 = (1 - tx) * (1 - ty);
  const w10 = tx * (1 - ty);
  const w01 = (1 - tx) * ty;
  const w11 = tx * ty;
  if (c00 === c00 && c10 === c10 && c01 === c01 && c11 === c11) {
    return c00 * w00 + c10 * w10 + c01 * w01 + c11 * w11;
  }
  // Renormalise over the corners that have data.
  let s = 0;
  let w = 0;
  if (c00 === c00) { s += c00 * w00; w += w00; }
  if (c10 === c10) { s += c10 * w10; w += w10; }
  if (c01 === c01) { s += c01 * w01; w += w01; }
  if (c11 === c11) { s += c11 * w11; w += w11; }
  return w > 1e-12 ? s / w : NaN;
}

export interface TimeBracket {
  i0: number;
  i1: number;
  /** Weight of i1 (0..1). */
  w: number;
}

/** Bracketing time slices for t (clamped to the available range). O(1) for uniform hourly grids, O(log n) fallback. */
export function timeBracket(times: ArrayLike<number>, t: number): TimeBracket {
  const n = times.length;
  if (n <= 1 || t <= times[0]) return { i0: 0, i1: 0, w: 0 };
  if (t >= times[n - 1]) return { i0: n - 1, i1: n - 1, w: 0 };
  const step = (times[n - 1] - times[0]) / (n - 1);
  let k = step > 0 ? Math.min(n - 2, Math.max(0, Math.floor((t - times[0]) / step))) : 0;
  if (times[k] > t || times[k + 1] < t) {
    let lo = 0;
    let hi = n - 2;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (times[mid + 1] <= t) lo = mid + 1;
      else if (times[mid] > t) hi = mid - 1;
      else {
        k = mid;
        break;
      }
    }
    if (lo > hi) k = Math.min(n - 2, Math.max(0, lo));
  }
  const span = times[k + 1] - times[k];
  return { i0: k, i1: k + 1, w: span > 0 ? (t - times[k]) / span : 0 };
}

function lerpNaN(a: number, b: number, w: number): number {
  if (a !== a) return w > 0.5 || b === b ? b : NaN;
  if (b !== b) return a;
  return a + (b - a) * w;
}

/** Interpolate a time series of 2-D fields at (lat, lon, t). NaN when outside the grid. */
export function sampleSeries(g: WindGrid, series: Float32Array[], lat: number, lon: number, t: number): number {
  const fi = axisIndex(g.lons, lon);
  const fj = axisIndex(g.lats, lat);
  if (fi < 0 || fj < 0 || series.length === 0) return NaN;
  const tb = timeBracket(g.times, t);
  const a = bilinear(series[tb.i0], g.nx, g.ny, fi, fj);
  if (tb.w === 0) return a;
  const b = bilinear(series[tb.i1], g.nx, g.ny, fi, fj);
  return lerpNaN(a, b, tb.w);
}

export interface PointSample {
  /** u/v/speed/gust in mph. */
  u: number;
  v: number;
  speed: number;
  gust: number;
  /** MSL pressure hPa. */
  pressure: number;
  /** J/kg. */
  cape: number;
  /** mm/h. */
  precip: number;
  /** Planetary boundary layer depth, m. NaN when unavailable. */
  blh: number;
}

export function samplePoint(g: WindGrid, lat: number, lon: number, t: number, level: LevelKey): PointSample | null {
  const u = sampleSeries(g, g.wind[level].u, lat, lon, t);
  const v = sampleSeries(g, g.wind[level].v, lat, lon, t);
  if (u !== u || v !== v) return null;
  return {
    u,
    v,
    speed: Math.hypot(u, v),
    gust: sampleSeries(g, g.gust, lat, lon, t),
    pressure: sampleSeries(g, g.pressure, lat, lon, t),
    cape: sampleSeries(g, g.cape, lat, lon, t),
    precip: sampleSeries(g, g.precip, lat, lon, t),
    blh: g.blh ? sampleSeries(g, g.blh, lat, lon, t) : NaN,
  };
}

/**
 * Priority weight of a micro-grid at a point: 1 in its interior, tapering
 * linearly to 0 across the outermost cell so the blend has no visible seam.
 */
export function microWeight(micro: Pick<WindGrid, 'lats' | 'lons'>, lat: number, lon: number): number {
  const nLat = micro.lats.length;
  const nLon = micro.lons.length;
  const south = micro.lats[0];
  const north = micro.lats[nLat - 1];
  const west = micro.lons[0];
  const east = micro.lons[nLon - 1];
  if (lat < south || lat > north || lon < west || lon > east) return 0;
  const dLat = nLat > 1 ? (north - south) / (nLat - 1) : 1;
  const dLon = nLon > 1 ? (east - west) / (nLon - 1) : 1;
  const edge = Math.min((lat - south) / dLat, (north - lat) / dLat, (lon - west) / dLon, (east - lon) / dLon);
  return edge <= 0 ? 0 : edge >= 1 ? 1 : edge;
}

function mix(a: number, b: number, w: number): number {
  // w = weight of b.
  if (a !== a) return b;
  if (b !== b) return a;
  return a * (1 - w) + b * w;
}

/** Samples the national grid with an optional high-res micro-grid blended on top. */
export class BlendedSampler {
  readonly national: WindGrid;
  readonly micro: WindGrid | null;

  constructor(national: WindGrid, micro: WindGrid | null = null) {
    this.national = national;
    this.micro = micro;
  }

  get bounds(): Bounds {
    const b = gridBounds(this.national);
    if (!this.micro) return b;
    const m = gridBounds(this.micro);
    return {
      south: Math.min(b.south, m.south),
      north: Math.max(b.north, m.north),
      west: Math.min(b.west, m.west),
      east: Math.max(b.east, m.east),
    };
  }

  get times(): number[] {
    return this.national.times;
  }

  sample(lat: number, lon: number, t: number, level: LevelKey): PointSample | null {
    const base = samplePoint(this.national, lat, lon, t, level);
    if (!this.micro) return base;
    const w = microWeight(this.micro, lat, lon);
    if (w <= 0) return base;
    const hi = samplePoint(this.micro, lat, lon, t, level);
    if (!hi) return base;
    if (!base) return hi;
    const u = mix(base.u, hi.u, w);
    const v = mix(base.v, hi.v, w);
    return {
      u,
      v,
      speed: Math.hypot(u, v),
      gust: mix(base.gust, hi.gust, w),
      pressure: mix(base.pressure, hi.pressure, w),
      cape: mix(base.cape, hi.cape, w),
      precip: mix(base.precip, hi.precip, w),
      blh: mix(base.blh, hi.blh, w),
    };
  }

  /** u/v wind in m/s (for physics), or null outside the data. Fast path: wind only (shared spatial/time lookup). */
  uvMs(lat: number, lon: number, t: number, level: LevelKey): { u: number; v: number } | null {
    const g = this.national;
    const W = g.wind[level];
    let u = NaN;
    let v = NaN;
    const fi = axisIndex(g.lons, lon);
    const fj = axisIndex(g.lats, lat);
    if (fi >= 0 && fj >= 0 && W.u.length > 0) {
      const tb = timeBracket(g.times, t);
      const ua = bilinear(W.u[tb.i0], g.nx, g.ny, fi, fj);
      const va = bilinear(W.v[tb.i0], g.nx, g.ny, fi, fj);
      if (tb.w === 0) {
        u = ua;
        v = va;
      } else {
        u = lerpNaN(ua, bilinear(W.u[tb.i1], g.nx, g.ny, fi, fj), tb.w);
        v = lerpNaN(va, bilinear(W.v[tb.i1], g.nx, g.ny, fi, fj), tb.w);
      }
    }
    if (this.micro) {
      const w = microWeight(this.micro, lat, lon);
      if (w > 0) {
        const mg = this.micro;
        const M = mg.wind[level];
        const mfi = axisIndex(mg.lons, lon);
        const mfj = axisIndex(mg.lats, lat);
        if (mfi >= 0 && mfj >= 0 && M.u.length > 0) {
          const mtb = timeBracket(mg.times, t);
          const mua = bilinear(M.u[mtb.i0], mg.nx, mg.ny, mfi, mfj);
          const mva = bilinear(M.v[mtb.i0], mg.nx, mg.ny, mfi, mfj);
          const mu = mtb.w === 0 ? mua : lerpNaN(mua, bilinear(M.u[mtb.i1], mg.nx, mg.ny, mfi, mfj), mtb.w);
          const mv = mtb.w === 0 ? mva : lerpNaN(mva, bilinear(M.v[mtb.i1], mg.nx, mg.ny, mfi, mfj), mtb.w);
          if (mu === mu && mv === mv) {
            if (u !== u || v !== v) {
              u = mu;
              v = mv;
            } else {
              u = mix(u, mu, w);
              v = mix(v, mv, w);
            }
          }
        }
      }
    }
    if (u !== u || v !== v) return null;
    return { u: u * MPH_TO_MS, v: v * MPH_TO_MS };
  }

  /** MSL pressure (hPa) only. */
  pressureAt(lat: number, lon: number, t: number): number {
    const a = sampleSeries(this.national, this.national.pressure, lat, lon, t);
    if (!this.micro) return a;
    const w = microWeight(this.micro, lat, lon);
    if (w <= 0) return a;
    return mix(a, sampleSeries(this.micro, this.micro.pressure, lat, lon, t), w);
  }

  /** PBL depth in metres, or null outside the data. */
  blhM(lat: number, lon: number, t: number): number | null {
    if (!this.national.blh) return null;
    let a = sampleSeries(this.national, this.national.blh, lat, lon, t);
    if (this.micro?.blh) {
      const w = microWeight(this.micro, lat, lon);
      if (w > 0) a = mix(a, sampleSeries(this.micro, this.micro.blh, lat, lon, t), w);
    }
    return a === a ? a : null;
  }

  /** Micro-grid-blended sample of an optional plume field, or null when absent / outside the data. */
  private optionalField(
    pick: (g: WindGrid) => Float32Array[] | undefined,
    lat: number,
    lon: number,
    t: number,
  ): number | null {
    const base = pick(this.national);
    if (!base?.length) return null;
    let a = sampleSeries(this.national, base, lat, lon, t);
    const hi = this.micro ? pick(this.micro) : undefined;
    if (this.micro && hi?.length) {
      const w = microWeight(this.micro, lat, lon);
      if (w > 0) a = mix(a, sampleSeries(this.micro, hi, lat, lon, t), w);
    }
    return a === a ? a : null;
  }

  /** Shortwave radiation in W/m2 (never negative), or null when absent / outside the data. */
  shortwaveWm2(lat: number, lon: number, t: number): number | null {
    const a = this.optionalField((g) => g.shortwave, lat, lon, t);
    return a === null ? null : Math.max(0, a);
  }

  /** Total cloud cover in percent (0..100), or null when absent / outside the data. */
  cloudCoverPct(lat: number, lon: number, t: number): number | null {
    const a = this.optionalField((g) => g.cloudCover, lat, lon, t);
    return a === null ? null : Math.min(100, Math.max(0, a));
  }

  /** 850 hPa vertical velocity in m/s (positive up), or null when absent / outside the data. */
  w850Ms(lat: number, lon: number, t: number): number | null {
    return this.optionalField((g) => g.w850, lat, lon, t);
  }

  /**
   * Snowfall rate in cm/h of fresh snow (never negative), or null when the
   * grid has no snowfall field (HUD grids, older cached cubes) or outside it.
   */
  snowfallCmH(lat: number, lon: number, t: number): number | null {
    const a = this.optionalField((g) => g.snowfall, lat, lon, t);
    return a === null ? null : Math.max(0, a);
  }

  /** Precipitation rate in mm/h (GFS hourly accumulation), or null outside the data. */
  precipMmH(lat: number, lon: number, t: number): number | null {
    if (!this.national.precip?.length) return null;
    let a = sampleSeries(this.national, this.national.precip, lat, lon, t);
    if (this.micro?.precip?.length) {
      const w = microWeight(this.micro, lat, lon);
      if (w > 0) a = mix(a, sampleSeries(this.micro, this.micro.precip, lat, lon, t), w);
    }
    return a === a ? Math.max(0, a) : null;
  }
}

/** A single-time, single-level snapshot interpolated once for fast per-particle sampling. */
export interface FrameField {
  bounds: Bounds;
  /** Writes u/v (mph) into out; returns false outside data. */
  uv(lat: number, lon: number, out: Float64Array): boolean;
}

interface Slice {
  g: WindGrid;
  u: Float32Array;
  v: Float32Array;
}

/** One 2-D field of a time series, linearly interpolated at time t. */
export function timeSlice(times: ArrayLike<number>, series: Float32Array[], t: number): Float32Array {
  const tb = timeBracket(times, t);
  const a = series[tb.i0];
  const b = series[tb.i1];
  const out = new Float32Array(a.length);
  for (let k = 0; k < a.length; k++) out[k] = lerpNaN(a[k], b[k], tb.w);
  return out;
}

function sliceAt(g: WindGrid, t: number, level: LevelKey): Slice {
  const tb = timeBracket(g.times, t);
  const U = g.wind[level].u;
  const V = g.wind[level].v;
  const n = g.nx * g.ny;
  const u = new Float32Array(n);
  const v = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    u[k] = lerpNaN(U[tb.i0][k], U[tb.i1][k], tb.w);
    v[k] = lerpNaN(V[tb.i0][k], V[tb.i1][k], tb.w);
  }
  return { g, u, v };
}

function sliceUV(s: Slice, lat: number, lon: number, out: Float64Array): boolean {
  const fi = axisIndex(s.g.lons, lon);
  const fj = axisIndex(s.g.lats, lat);
  if (fi < 0 || fj < 0) return false;
  const u = bilinear(s.u, s.g.nx, s.g.ny, fi, fj);
  const v = bilinear(s.v, s.g.nx, s.g.ny, fi, fj);
  if (u !== u || v !== v) return false;
  out[0] = u;
  out[1] = v;
  return true;
}

export function buildFrameField(sampler: BlendedSampler, t: number, level: LevelKey): FrameField {
  const base = sliceAt(sampler.national, t, level);
  const micro = sampler.micro ? sliceAt(sampler.micro, t, level) : null;
  const tmp = new Float64Array(2);
  return {
    bounds: sampler.bounds,
    uv(lat, lon, out) {
      const ok = sliceUV(base, lat, lon, out);
      if (!micro) return ok;
      const w = microWeight(micro.g, lat, lon);
      if (w <= 0 || !sliceUV(micro, lat, lon, tmp)) return ok;
      if (!ok) {
        out[0] = tmp[0];
        out[1] = tmp[1];
        return true;
      }
      out[0] = out[0] * (1 - w) + tmp[0] * w;
      out[1] = out[1] * (1 - w) + tmp[1] * w;
      return true;
    },
  };
}

/** Build lat/lon axes for a regular grid. */
export function buildAxes(
  south: number,
  north: number,
  ny: number,
  west: number,
  east: number,
  nx: number,
): { lats: number[]; lons: number[] } {
  const round = (x: number) => Math.round(x * 1e4) / 1e4;
  const lats = Array.from({ length: ny }, (_, j) => round(ny === 1 ? south : south + ((north - south) * j) / (ny - 1)));
  const lons = Array.from({ length: nx }, (_, i) => round(nx === 1 ? west : west + ((east - west) * i) / (nx - 1)));
  return { lats, lons };
}

/** Axes for a square micro-grid centred on a point. */
export function microAxes(lat: number, lon: number, half = 2.1, step = 0.7): { lats: number[]; lons: number[] } {
  const n = Math.round((2 * half) / step) + 1;
  const cLat = Math.max(-85 + half, Math.min(85 - half, lat));
  const cLon = Math.max(-179.9 + half, Math.min(179.9 - half, lon));
  const c = (x: number) => Math.round(x * 100) / 100;
  return buildAxes(c(cLat - half), c(cLat + half), n, c(cLon - half), c(cLon + half), n);
}
