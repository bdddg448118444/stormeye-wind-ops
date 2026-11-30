// Telemetry around a locked eye, computed from the blended sampler.
import type { BlendedSampler } from './grid';
import { vorticityAt, type EyeProbe } from './vorticity';
import type { TrackPoint } from './trajectory';
import { DEG2RAD } from './wind';

export interface EyeTelemetry {
  /** hPa at the eye. */
  pressure: number;
  /** 10m wind at the eye (mph). */
  wind: number;
  gust: number;
  /** Max 10m wind / gust within ~1° of the eye (mph). */
  maxWind: number;
  maxGust: number;
  /** Max 850 hPa inflow wind within ~1° (mph). */
  inflow850: number;
  /** 850 hPa relative vorticity, s^-1. */
  zeta: number;
  cape: number;
  precip: number;
}

const RING_R = [0, 0.35, 0.7, 1.0];
const RING_B = Array.from({ length: 12 }, (_, k) => k * 30);

function ringMax(s: BlendedSampler, lat: number, lon: number, t: number) {
  let maxWind = NaN;
  let maxGust = NaN;
  let inflow = NaN;
  const cosLat = Math.max(0.2, Math.cos(lat * DEG2RAD));
  for (const r of RING_R) {
    for (const b of r === 0 ? [0] : RING_B) {
      const la = lat + r * Math.cos(b * DEG2RAD);
      const lo = lon + (r * Math.sin(b * DEG2RAD)) / cosLat;
      const p = s.sample(la, lo, t, '10m');
      if (p) {
        if (!(p.speed <= maxWind)) maxWind = p.speed;
        if (p.gust === p.gust && !(p.gust <= maxGust)) maxGust = p.gust;
      }
      const q = s.uvMs(la, lo, t, '850');
      if (q) {
        const mph = Math.hypot(q.u, q.v) / 0.44704;
        if (!(mph <= inflow)) inflow = mph;
      }
    }
  }
  return { maxWind, maxGust, inflow };
}

export function eyeTelemetry(s: BlendedSampler, lat: number, lon: number, t: number): EyeTelemetry | null {
  const c = s.sample(lat, lon, t, '10m');
  if (!c) return null;
  const ring = ringMax(s, lat, lon, t);
  return {
    pressure: c.pressure,
    wind: c.speed,
    gust: c.gust,
    maxWind: ring.maxWind,
    maxGust: ring.maxGust,
    inflow850: ring.inflow,
    zeta: vorticityAt((la, lo) => s.uvMs(la, lo, t, '850'), lat, lon, 0.35),
    cape: c.cape,
    precip: c.precip,
  };
}

/** Probe used by Snap-to-Eye: 850 hPa vorticity + MSL pressure at time t. */
export function eyeProbe(s: BlendedSampler, t: number): (lat: number, lon: number) => EyeProbe | null {
  return (lat, lon) => {
    const zeta = vorticityAt((la, lo) => s.uvMs(la, lo, t, '850'), lat, lon, 0.35);
    const pressure = s.pressureAt(lat, lon, t);
    if (zeta !== zeta && pressure !== pressure) return null;
    return { zeta, pressure };
  };
}

export interface TrackSample {
  leadH: number;
  t: number;
  /** Max 10m wind within ~1° of the eye, mph. */
  wind: number;
  gust: number;
  pressure: number;
}

/** Wind & pressure along the forward track (one sample per track point). */
export function trackSeries(s: BlendedSampler, track: TrackPoint[]): TrackSample[] {
  return track
    .filter((p) => p.leadH >= 0)
    .map((p) => {
      const ring = ringMax(s, p.lat, p.lon, p.t);
      return {
        leadH: p.leadH,
        t: p.t,
        wind: ring.maxWind,
        gust: ring.maxGust,
        pressure: s.pressureAt(p.lat, p.lon, p.t),
      };
    });
}
