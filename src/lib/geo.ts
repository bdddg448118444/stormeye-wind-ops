// Spherical Earth helpers (mean radius). Angles in degrees, distances in metres.
import { DEG2RAD, RAD2DEG, normDeg } from './wind';

export const EARTH_RADIUS_M = 6_371_008.8;

export interface LatLon {
  lat: number;
  lon: number;
}

/** Wrap longitude to [-180, 180). */
export function wrapLon(lon: number): number {
  const l = ((((lon + 180) % 360) + 360) % 360) - 180;
  return l;
}

/** Great-circle distance (haversine). */
export function distanceM(a: LatLon, b: LatLon): number {
  const p1 = a.lat * DEG2RAD;
  const p2 = b.lat * DEG2RAD;
  const dp = p2 - p1;
  const dl = (b.lon - a.lon) * DEG2RAD;
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Initial great-circle bearing from a to b, [0, 360). */
export function bearingDeg(a: LatLon, b: LatLon): number {
  const p1 = a.lat * DEG2RAD;
  const p2 = b.lat * DEG2RAD;
  const dl = (b.lon - a.lon) * DEG2RAD;
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return normDeg(Math.atan2(y, x) * RAD2DEG);
}

/** Point reached by travelling `distM` along great circle starting on `bearing`. */
export function destination(from: LatLon, bearing: number, distM: number): LatLon {
  const d = distM / EARTH_RADIUS_M;
  const b = bearing * DEG2RAD;
  const p1 = from.lat * DEG2RAD;
  const l1 = from.lon * DEG2RAD;
  const sinP2 = Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(b);
  const p2 = Math.asin(Math.max(-1, Math.min(1, sinP2)));
  const y = Math.sin(b) * Math.sin(d) * Math.cos(p1);
  const x = Math.cos(d) - Math.sin(p1) * sinP2;
  const l2 = l1 + Math.atan2(y, x);
  return { lat: p2 * RAD2DEG, lon: wrapLon(l2 * RAD2DEG) };
}

/**
 * Move a point by a velocity (u east, v north, m/s) for dt seconds along the
 * great circle with that initial heading. Negative dt moves backwards.
 */
export function advect(from: LatLon, u: number, v: number, dtSec: number): LatLon {
  const speed = Math.hypot(u, v);
  if (speed < 1e-9 || dtSec === 0) return { lat: from.lat, lon: from.lon };
  const heading = Math.atan2(u, v) * RAD2DEG;
  const dist = speed * dtSec;
  return dist >= 0
    ? destination(from, heading, dist)
    : destination(from, heading + 180, -dist);
}

/** Metres per degree of latitude / longitude at a given latitude. */
export function metresPerDegree(lat: number): { mLat: number; mLon: number } {
  const mLat = EARTH_RADIUS_M * DEG2RAD;
  return { mLat, mLon: mLat * Math.cos(lat * DEG2RAD) };
}
