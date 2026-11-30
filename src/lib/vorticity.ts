// Relative vorticity, synoptic vortex scanning and "snap to eye".
//
// Spherical relative vorticity:
//   zeta = (1 / (R cos phi)) dv/dlambda - (1 / R) du/dphi + (u tan phi) / R
// Positive zeta = cyclonic (counter-clockwise) spin in the Northern Hemisphere.
import { DEG2RAD } from './wind';
import { EARTH_RADIUS_M, distanceM, type LatLon } from './geo';

/** Vorticity (s^-1) at every node of a lat/lon grid. u, v in m/s, row-major [j*nx+i]. */
export function vorticityField(
  u: ArrayLike<number>,
  v: ArrayLike<number>,
  lats: ArrayLike<number>,
  lons: ArrayLike<number>,
): Float32Array {
  const nx = lons.length;
  const ny = lats.length;
  const out = new Float32Array(nx * ny);
  for (let j = 0; j < ny; j++) {
    const jm = Math.max(0, j - 1);
    const jp = Math.min(ny - 1, j + 1);
    const phi = lats[j] * DEG2RAD;
    const cosPhi = Math.max(1e-6, Math.cos(phi));
    const dPhi = (lats[jp] - lats[jm]) * DEG2RAD;
    for (let i = 0; i < nx; i++) {
      const im = Math.max(0, i - 1);
      const ip = Math.min(nx - 1, i + 1);
      const dLam = (lons[ip] - lons[im]) * DEG2RAD;
      const k = j * nx + i;
      const dvdx = dLam !== 0 ? (v[j * nx + ip] - v[j * nx + im]) / (EARTH_RADIUS_M * cosPhi * dLam) : 0;
      const dudy = dPhi !== 0 ? (u[jp * nx + i] - u[jm * nx + i]) / (EARTH_RADIUS_M * dPhi) : 0;
      const z = dvdx - dudy + (u[k] * Math.tan(phi)) / EARTH_RADIUS_M;
      out[k] = Number.isFinite(z) ? z : NaN;
    }
  }
  return out;
}

/** Vorticity (s^-1) at a point from any u/v (m/s) sampler, by central differences of half-width h degrees. */
export function vorticityAt(
  uv: (lat: number, lon: number) => { u: number; v: number } | null,
  lat: number,
  lon: number,
  hDeg = 0.35,
): number {
  const e = uv(lat, lon + hDeg);
  const w = uv(lat, lon - hDeg);
  const n = uv(lat + hDeg, lon);
  const s = uv(lat - hDeg, lon);
  const c = uv(lat, lon);
  if (!e || !w || !n || !s || !c) return NaN;
  const phi = lat * DEG2RAD;
  const dx = EARTH_RADIUS_M * Math.cos(phi) * 2 * hDeg * DEG2RAD;
  const dy = EARTH_RADIUS_M * 2 * hDeg * DEG2RAD;
  return (e.v - w.v) / dx - (n.u - s.u) / dy + (c.u * Math.tan(phi)) / EARTH_RADIUS_M;
}

/** Vertex offset (-0.5..0.5) of a parabola through three equally spaced values. */
export function parabolicOffset(a: number, b: number, c: number): number {
  const den = a - 2 * b + c;
  if (!Number.isFinite(den) || Math.abs(den) < 1e-12) return 0;
  return Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den));
}

export interface VortexInput {
  lats: number[];
  lons: number[];
  /** m/s */
  u: ArrayLike<number>;
  v: ArrayLike<number>;
  /** hPa */
  pressure: ArrayLike<number>;
  /** mm/h (optional) */
  precip?: ArrayLike<number>;
  /** J/kg (optional) */
  cape?: ArrayLike<number>;
}

export interface VortexCandidate {
  lat: number;
  lon: number;
  /** s^-1 */
  zeta: number;
  pressure: number;
  precip: number;
  cape: number;
  /** hPa below the surrounding ring. */
  depth: number;
  isPressureMin: boolean;
  isVortMax: boolean;
  score: number;
}

export interface ScanOptions {
  /** Minimum cyclonic vorticity for a vorticity maximum, s^-1. */
  minZeta?: number;
  maxCount?: number;
}

/**
 * Find spinning low-pressure centres: interior grid nodes that are local
 * cyclonic-vorticity maxima and/or MSL pressure minima, refined to sub-grid
 * position with a parabolic fit, scored by spin + pressure depth + precip + CAPE.
 */
export function scanVortices(input: VortexInput, opts: ScanOptions = {}): VortexCandidate[] {
  const { lats, lons, u, v, pressure } = input;
  const minZeta = opts.minZeta ?? 2e-5;
  const maxCount = opts.maxCount ?? 8;
  const nx = lons.length;
  const ny = lats.length;
  if (nx < 3 || ny < 3) return [];
  const zeta = vorticityField(u, v, lats, lons);
  const at = (f: ArrayLike<number>, i: number, j: number) => f[j * nx + i];
  const found: VortexCandidate[] = [];

  for (let j = 1; j < ny - 1; j++) {
    for (let i = 1; i < nx - 1; i++) {
      const z = at(zeta, i, j);
      const p = at(pressure, i, j);
      if (!Number.isFinite(z)) continue;
      let isVortMax = true;
      let isPressureMin = Number.isFinite(p);
      let ringSum = 0;
      let ringN = 0;
      for (let dj = -1; dj <= 1; dj++) {
        for (let di = -1; di <= 1; di++) {
          if (!di && !dj) continue;
          const zn = at(zeta, i + di, j + dj);
          const pn = at(pressure, i + di, j + dj);
          if (Number.isFinite(zn) && zn >= z) isVortMax = false;
          if (Number.isFinite(pn)) {
            if (pn <= p) isPressureMin = false;
            ringSum += pn;
            ringN++;
          }
        }
      }
      const vortOk = isVortMax && z >= minZeta;
      const lowOk = isPressureMin && z >= minZeta * 0.25;
      if (!vortOk && !lowOk) continue;

      // Refine on the field that defines the centre.
      const f = isPressureMin ? pressure : zeta;
      const sign = isPressureMin ? 1 : -1; // minimise pressure, maximise vorticity
      const ox = parabolicOffset(sign * at(f, i - 1, j), sign * at(f, i, j), sign * at(f, i + 1, j));
      const oy = parabolicOffset(sign * at(f, i, j - 1), sign * at(f, i, j), sign * at(f, i, j + 1));
      const lon = lons[i] + ox * (lons[i + 1] - lons[i]);
      const lat = lats[j] + oy * (lats[j + 1] - lats[j]);

      const depth = ringN > 0 && Number.isFinite(p) ? ringSum / ringN - p : 0;
      const precip = input.precip ? at(input.precip, i, j) || 0 : 0;
      const cape = input.cape ? at(input.cape, i, j) || 0 : 0;
      const score =
        Math.max(0, z) / 1e-5 +
        Math.max(0, depth) * 2 +
        Math.min(precip, 10) * 0.8 +
        Math.min(cape, 4000) / 1000 +
        (isPressureMin && isVortMax ? 2 : 0);
      found.push({ lat, lon, zeta: z, pressure: p, precip, cape, depth, isPressureMin, isVortMax, score });
    }
  }

  found.sort((a, b) => b.score - a.score);
  // Merge duplicates that describe the same system (within ~1.5 cells).
  const cell = Math.max(lats[1] - lats[0], lons[1] - lons[0]);
  const kept: VortexCandidate[] = [];
  for (const c of found) {
    if (kept.some((k) => Math.hypot(k.lat - c.lat, (k.lon - c.lon) * Math.cos(c.lat * DEG2RAD)) < cell * 1.5)) continue;
    kept.push(c);
    if (kept.length >= maxCount) break;
  }
  return kept;
}

export interface EyeProbe {
  /** s^-1 */
  zeta: number;
  /** hPa */
  pressure: number;
}

export type SnapMethod = 'nws-cell' | 'vorticity' | 'pressure' | 'none';

export interface EyeFix extends LatLon {
  zeta: number;
  pressure: number;
  method: SnapMethod;
  /** Index into the supplied cell list when method === 'nws-cell'. */
  cellIndex?: number;
}

/**
 * Search a disc of `radiusDeg` around `center` for the meteorological eye:
 * the point maximising cyclonic vorticity + pressure deficit, with a mild
 * pull toward the user's pin to break ties.
 */
export function findEyeInField(
  probe: (lat: number, lon: number) => EyeProbe | null,
  center: LatLon,
  radiusDeg = 2.5,
  stepDeg = 0.125,
): EyeFix {
  const pts: { lat: number; lon: number; z: number; p: number; d: number }[] = [];
  let pSum = 0;
  let pN = 0;
  for (let dLat = -radiusDeg; dLat <= radiusDeg + 1e-9; dLat += stepDeg) {
    for (let dLon = -radiusDeg; dLon <= radiusDeg + 1e-9; dLon += stepDeg) {
      const d = Math.hypot(dLat, dLon);
      if (d > radiusDeg + 1e-9) continue;
      const lat = center.lat + dLat;
      const lon = center.lon + dLon;
      const pr = probe(lat, lon);
      if (!pr) continue;
      pts.push({ lat, lon, z: pr.zeta, p: pr.pressure, d });
      if (Number.isFinite(pr.pressure)) {
        pSum += pr.pressure;
        pN++;
      }
    }
  }
  if (pts.length === 0) return { ...center, zeta: NaN, pressure: NaN, method: 'none' };
  const pMean = pN ? pSum / pN : NaN;
  let best = pts[0];
  let bestScore = -Infinity;
  let bestZ = 0;
  let bestP = 0;
  for (const q of pts) {
    const zs = Number.isFinite(q.z) ? Math.max(0, q.z) / 1e-5 : 0;
    const ps = Number.isFinite(q.p) && Number.isFinite(pMean) ? Math.max(0, pMean - q.p) * 1.5 : 0;
    const s = zs + ps - (q.d / radiusDeg) * 0.5;
    if (s > bestScore) {
      bestScore = s;
      best = q;
      bestZ = zs;
      bestP = ps;
    }
  }
  if (bestZ + bestP < 0.25) return { ...center, zeta: best.z, pressure: best.p, method: 'none' };
  return {
    lat: best.lat,
    lon: best.lon,
    zeta: best.z,
    pressure: best.p,
    method: bestZ >= bestP ? 'vorticity' : 'pressure',
  };
}

/**
 * Snap a pinned point to the nearest active severe cell centroid (when one is
 * within 60% of the search radius) or else to the field's vortex eye.
 */
export function snapToEye(
  probe: (lat: number, lon: number) => EyeProbe | null,
  center: LatLon,
  cells: LatLon[] = [],
  radiusDeg = 2.5,
): EyeFix {
  const radiusM = radiusDeg * 111_195;
  let bestIdx = -1;
  let bestDist = Infinity;
  cells.forEach((c, idx) => {
    const d = distanceM(center, c);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = idx;
    }
  });
  if (bestIdx >= 0 && bestDist <= radiusM * 0.6) {
    const c = cells[bestIdx];
    const pr = probe(c.lat, c.lon);
    return {
      lat: c.lat,
      lon: c.lon,
      zeta: pr?.zeta ?? NaN,
      pressure: pr?.pressure ?? NaN,
      method: 'nws-cell',
      cellIndex: bestIdx,
    };
  }
  return findEyeInField(probe, center, radiusDeg);
}

/** Scan a forecast grid (wind in mph) at time t for synoptic vortex centres. */
export function scanGridVortices(
  grid: {
    lats: number[];
    lons: number[];
    times: number[];
    wind: Record<string, { u: Float32Array[]; v: Float32Array[] }>;
    pressure: Float32Array[];
    precip: Float32Array[];
    cape: Float32Array[];
  },
  t: number,
  timeSliceFn: (times: number[], series: Float32Array[], t: number) => Float32Array,
  level = '850',
  opts: ScanOptions = { minZeta: 1e-5, maxCount: 6 },
): VortexCandidate[] {
  const MPH_TO_MS = 0.44704;
  const u = timeSliceFn(grid.times, grid.wind[level].u, t).map((x) => x * MPH_TO_MS);
  const v = timeSliceFn(grid.times, grid.wind[level].v, t).map((x) => x * MPH_TO_MS);
  return scanVortices(
    {
      lats: grid.lats,
      lons: grid.lons,
      u,
      v,
      pressure: timeSliceFn(grid.times, grid.pressure, t),
      precip: timeSliceFn(grid.times, grid.precip, t),
      cape: timeSliceFn(grid.times, grid.cape, t),
    },
    opts,
  );
}
