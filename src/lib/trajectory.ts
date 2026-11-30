// Physics-based forward tracking of a storm eye.
//
// Each mode defines a motion vector from the multi-level wind field. The eye
// is advected along great circles with 2nd-order Runge-Kutta (midpoint)
// time-stepping through the time-varying hourly forecast.
import type { LevelKey } from './grid';
import { advect, bearingDeg, destination, distanceM, type LatLon } from './geo';
import { normDeg } from './wind';

export type TrackMode = 'steering' | 'bunkers' | 'surface';

export interface TrackModeInfo {
  label: string;
  short: string;
  desc: string;
  /** Cone radius at t0 (km) and growth (km per forecast hour). */
  coneR0Km: number;
  coneGrowKmH: number;
}

export const TRACK_MODES: Record<TrackMode, TrackModeInfo> = {
  steering: {
    label: 'Storm Steering (850–500 hPa)',
    short: 'STEERING',
    desc: 'Deep-layer steering 0.3·V850 + 0.7·V500. Cyclones, fronts, MCSs, hurricanes.',
    coneR0Km: 15,
    coneGrowKmH: 9,
  },
  bunkers: {
    label: 'Supercell (Bunkers Right-Mover)',
    short: 'SUPERCELL',
    desc: 'Mean flow + 7.5 m/s right of the 10m→500 hPa shear. Rotating storms & tornadoes.',
    coneR0Km: 8,
    coneGrowKmH: 7,
  },
  surface: {
    label: 'Surface / Plume Drift (10m–80m)',
    short: 'SURFACE',
    desc: 'Low-level drift 0.5·V10m + 0.5·V80m with dispersion. Smoke, dust, outflow.',
    coneR0Km: 5,
    coneGrowKmH: 12,
  },
};

export const TRACK_MODE_KEYS = Object.keys(TRACK_MODES) as TrackMode[];

export interface Vec {
  u: number;
  v: number;
}

/** Wind (m/s) at a level, point and time; null when outside the data. */
export type LevelWind = (level: LevelKey, lat: number, lon: number, t: number) => Vec | null;

export const BUNKERS_DEVIATION_MS = 7.5;

/** Bunkers right-mover: mean wind plus D m/s perpendicular to the right of the shear vector. */
export function bunkersRightMover(mean: Vec, shear: Vec, deviation = BUNKERS_DEVIATION_MS): Vec {
  const mag = Math.hypot(shear.u, shear.v);
  if (mag < 1e-6) return { u: mean.u, v: mean.v };
  // Rotate shear 90° clockwise: (u, v) -> (v, -u).
  return {
    u: mean.u + (deviation * shear.v) / mag,
    v: mean.v - (deviation * shear.u) / mag,
  };
}

function weighted(parts: [Vec | null, number][]): Vec | null {
  let u = 0;
  let v = 0;
  let w = 0;
  for (const [vec, wt] of parts) {
    if (!vec) continue;
    u += vec.u * wt;
    v += vec.v * wt;
    w += wt;
  }
  return w > 0 ? { u: u / w, v: v / w } : null;
}

/** The mode's storm motion (m/s) at a point and time. */
export function motionVector(wind: LevelWind, lat: number, lon: number, t: number, mode: TrackMode): Vec | null {
  switch (mode) {
    case 'steering':
      return weighted([
        [wind('850', lat, lon, t), 0.3],
        [wind('500', lat, lon, t), 0.7],
      ]);
    case 'surface':
      return weighted([
        [wind('10m', lat, lon, t), 0.5],
        [wind('80m', lat, lon, t), 0.5],
      ]);
    case 'bunkers': {
      const v10 = wind('10m', lat, lon, t);
      const v80 = wind('80m', lat, lon, t);
      const v850 = wind('850', lat, lon, t);
      const v500 = wind('500', lat, lon, t);
      // 0–6 km non-pressure-weighted mean approximated from the available levels.
      const mean = weighted([
        [v10, 0.15],
        [v80, 0.15],
        [v850, 0.35],
        [v500, 0.35],
      ]);
      if (!mean) return null;
      if (!v10 || !v500) return mean;
      return bunkersRightMover(mean, { u: v500.u - v10.u, v: v500.v - v10.v });
    }
  }
}

export interface TrackOptions {
  start: LatLon;
  /** Epoch ms of the start position. */
  t0: number;
  mode: TrackMode;
  wind: LevelWind;
  hoursForward?: number;
  hoursBack?: number;
  /** Integration sub-step, minutes. */
  stepMin?: number;
  /** Official NWS storm motion (m/s) blended in near t0. */
  nwsMotion?: Vec | null;
  /** e-folding time (h) of the NWS blend. */
  nwsDecayH?: number;
}

export interface TrackPoint extends LatLon {
  t: number;
  /** Hours relative to t0 (negative = past). */
  leadH: number;
  /** Translation velocity (m/s). */
  u: number;
  v: number;
  speedMs: number;
  /** Heading the eye is moving toward. */
  headingDeg: number;
  /** True when the eye left the data and moved on persistence. */
  extrapolated: boolean;
}

const HOUR_MS = 3_600_000;

/**
 * Integrate the eye forward (and optionally backward) with RK2 midpoint steps.
 * Returns hourly points sorted by time, including the start point (leadH 0).
 */
export function computeTrack(opts: TrackOptions): TrackPoint[] {
  const fwd = opts.hoursForward ?? 24;
  const back = opts.hoursBack ?? 0;
  const stepMin = opts.stepMin ?? 10;
  const decay = opts.nwsDecayH ?? 6;
  const nws = opts.nwsMotion ?? null;

  const motion = (p: LatLon, t: number): Vec | null => {
    const m = motionVector(opts.wind, p.lat, p.lon, t, opts.mode);
    if (!nws) return m;
    const a = Math.exp(-Math.abs(t - opts.t0) / (decay * HOUR_MS));
    if (!m) return a > 0.05 ? nws : null;
    return { u: a * nws.u + (1 - a) * m.u, v: a * nws.v + (1 - a) * m.v };
  };

  const integrate = (hours: number, dir: 1 | -1): TrackPoint[] => {
    const pts: TrackPoint[] = [];
    let pos: LatLon = { ...opts.start };
    let t = opts.t0;
    let last: Vec = motion(pos, t) ?? { u: 0, v: 0 };
    const stepsPerHour = Math.max(1, Math.round(60 / stepMin));
    const dt = (dir * HOUR_MS) / stepsPerHour; // ms
    for (let h = 1; h <= hours; h++) {
      let extrapolated = false;
      for (let s = 0; s < stepsPerHour; s++) {
        const dtSec = dt / 1000;
        const k1 = motion(pos, t);
        if (!k1) extrapolated = true;
        const v1 = k1 ?? last;
        const mid = advect(pos, v1.u, v1.v, dtSec / 2);
        const k2 = motion(mid, t + dt / 2) ?? v1;
        pos = advect(pos, k2.u, k2.v, dtSec);
        t += dt;
        last = k2;
      }
      const m = motion(pos, t) ?? last;
      pts.push(makePoint(pos, t, opts.t0, m, extrapolated));
    }
    return pts;
  };

  const m0 = motion(opts.start, opts.t0) ?? { u: 0, v: 0 };
  const startPt = makePoint(opts.start, opts.t0, opts.t0, m0, false);
  const past = back > 0 ? integrate(back, -1).reverse() : [];
  const future = fwd > 0 ? integrate(fwd, 1) : [];
  return [...past, startPt, ...future];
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

/** Eye position at any time, linearly interpolated between track points (clamped). */
export function positionAt(track: TrackPoint[], t: number): TrackPoint | null {
  if (track.length === 0) return null;
  if (t <= track[0].t) return track[0];
  const last = track[track.length - 1];
  if (t >= last.t) return last;
  let k = 0;
  while (k < track.length - 2 && track[k + 1].t <= t) k++;
  const a = track[k];
  const b = track[k + 1];
  const w = (t - a.t) / (b.t - a.t);
  const u = a.u + (b.u - a.u) * w;
  const v = a.v + (b.v - a.v) * w;
  const speedMs = Math.hypot(u, v);
  return {
    lat: a.lat + (b.lat - a.lat) * w,
    lon: a.lon + (b.lon - a.lon) * w,
    t,
    leadH: a.leadH + (b.leadH - a.leadH) * w,
    u,
    v,
    speedMs,
    headingDeg: speedMs > 1e-6 ? normDeg((Math.atan2(u, v) * 180) / Math.PI) : a.headingDeg,
    extrapolated: a.extrapolated || b.extrapolated,
  };
}

export const WAYPOINT_HOURS = [1, 3, 6, 12, 18, 24] as const;

export function waypoints(track: TrackPoint[]): TrackPoint[] {
  return WAYPOINT_HOURS.map((h) => track.find((p) => Math.abs(p.leadH - h) < 1e-6)).filter(
    (p): p is TrackPoint => !!p,
  );
}

export function coneRadiusKm(mode: TrackMode, leadH: number): number {
  const m = TRACK_MODES[mode];
  return m.coneR0Km + m.coneGrowKmH * Math.abs(leadH);
}

/**
 * Uncertainty cone polygon ring ([lon, lat] pairs, closed) around the forward
 * part of a track, widening with lead time, with round caps at both ends.
 */
export function buildCone(track: TrackPoint[], mode: TrackMode): [number, number][] {
  const pts = track.filter((p) => p.leadH >= 0);
  if (pts.length === 0) return [];
  const headings = pts.map((p, i) => {
    const a = pts[Math.max(0, i - 1)];
    const b = pts[Math.min(pts.length - 1, i + 1)];
    if (distanceM(a, b) < 1) return p.headingDeg;
    return bearingDeg(a, b);
  });
  const left: [number, number][] = [];
  const right: [number, number][] = [];
  pts.forEach((p, i) => {
    const r = coneRadiusKm(mode, p.leadH) * 1000;
    const l = destination(p, headings[i] - 90, r);
    const rt = destination(p, headings[i] + 90, r);
    left.push([l.lon, l.lat]);
    right.push([rt.lon, rt.lat]);
  });
  const cap = (p: TrackPoint, from: number, to: number, r: number): [number, number][] => {
    const out: [number, number][] = [];
    const n = 10;
    for (let k = 1; k < n; k++) {
      const b = from + ((to - from) * k) / n;
      const q = destination(p, b, r);
      out.push([q.lon, q.lat]);
    }
    return out;
  };
  const end = pts[pts.length - 1];
  const hEnd = headings[headings.length - 1];
  const start = pts[0];
  const hStart = headings[0];
  const ring: [number, number][] = [
    ...left,
    ...cap(end, hEnd - 90, hEnd + 90, coneRadiusKm(mode, end.leadH) * 1000),
    ...right.reverse(),
    ...cap(start, hStart + 90, hStart + 270, coneRadiusKm(mode, start.leadH) * 1000),
  ];
  ring.push(ring[0]);
  return ring;
}
