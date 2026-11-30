import { describe, expect, it } from 'vitest';
import {
  bunkersRightMover,
  buildCone,
  computeTrack,
  coneRadiusKm,
  motionVector,
  positionAt,
  waypoints,
  type LevelWind,
} from './trajectory';
import { BlendedSampler, type LevelKey } from './grid';
import { distanceM, EARTH_RADIUS_M } from './geo';
import { DEG2RAD, MS_TO_MPH } from './wind';
import { HOUR, makeGrid, pointInRing, range } from '../test/fixtures';

const T0 = Date.UTC(2026, 10, 22, 18);

function uniform(levels: Partial<Record<LevelKey, { u: number; v: number }>>): LevelWind {
  return (level) => levels[level] ?? null;
}

describe('motion vectors per mode', () => {
  it('steering = 0.3·V850 + 0.7·V500', () => {
    const w = uniform({ '850': { u: 10, v: 0 }, '500': { u: 30, v: 10 } });
    const m = motionVector(w, 35, -95, T0, 'steering')!;
    expect(m.u).toBeCloseTo(24);
    expect(m.v).toBeCloseTo(7);
  });
  it('surface drift = 0.5·V10 + 0.5·V80', () => {
    const w = uniform({ '10m': { u: 0, v: 10 }, '80m': { u: 0, v: 20 } });
    expect(motionVector(w, 35, -95, T0, 'surface')).toEqual({ u: 0, v: 15 });
  });
  it('Bunkers right-mover deviates 7.5 m/s to the right of the shear', () => {
    const w = uniform({
      '10m': { u: 0, v: 0 },
      '80m': { u: 0, v: 0 },
      '850': { u: 10, v: 0 },
      '500': { u: 20, v: 0 },
    });
    const m = motionVector(w, 35, -95, T0, 'bunkers')!;
    // mean = 0.35·10 + 0.35·20 = 10.5 east; eastward shear → deviation to the south.
    expect(m.u).toBeCloseTo(10.5);
    expect(m.v).toBeCloseTo(-7.5);
  });
  it('bunkersRightMover: northward shear deviates east; no shear = mean', () => {
    const m = bunkersRightMover({ u: 5, v: 5 }, { u: 0, v: 20 });
    expect(m.u).toBeCloseTo(12.5);
    expect(m.v).toBeCloseTo(5);
    expect(bunkersRightMover({ u: 3, v: 4 }, { u: 0, v: 0 })).toEqual({ u: 3, v: 4 });
  });
  it('falls back to the available level when one is missing', () => {
    const w = uniform({ '500': { u: 12, v: 0 } });
    const m = motionVector(w, 35, -95, T0, 'steering')!;
    expect(m.u).toBeCloseTo(12, 9);
    expect(m.v).toBeCloseTo(0, 9);
    expect(motionVector(uniform({}), 35, -95, T0, 'steering')).toBeNull();
  });
});

describe('RK2 trajectory integration', () => {
  it('uniform 20 m/s westerly steering carries the eye ~1728 km east in 24 h', () => {
    const w = uniform({ '850': { u: 20, v: 0 }, '500': { u: 20, v: 0 } });
    const start = { lat: 35, lon: -100 };
    const track = computeTrack({ start, t0: T0, mode: 'steering', wind: w });
    expect(track).toHaveLength(25);
    expect(track[0].leadH).toBe(0);
    const end = track[24];
    expect(end.leadH).toBe(24);
    expect(end.t).toBe(T0 + 24 * HOUR);
    expect(distanceM(start, end) / 1000).toBeCloseTo(1728, -1);
    expect(end.lon).toBeGreaterThan(start.lon);
    expect(Math.abs(end.lat - start.lat)).toBeLessThan(0.3);
    expect(end.headingDeg).toBeCloseTo(90, 3);
  });

  it('integrates a time-varying wind exactly (u = a·t)', () => {
    const a = 10 / (24 * HOUR); // ramps 0 → 10 m/s over 24 h
    const w: LevelWind = (_l, _la, _lo, t) => ({ u: a * (t - T0), v: 0 });
    const start = { lat: 0.0001, lon: 0 };
    const track = computeTrack({ start, t0: T0, mode: 'surface', wind: w });
    // x = ½·a·t² with t in seconds: average 5 m/s over 86400 s = 432 km.
    expect(distanceM(start, track[24]) / 1000).toBeCloseTo(432, 0);
  });

  it('keeps a near-perfect circle in a solid-body vortex (RK2 stability)', () => {
    const lat0 = 30;
    const lon0 = -90;
    const omega = (2 * Math.PI) / (24 * 3600); // one revolution per day
    const w: LevelWind = (_l, lat, lon) => {
      const x = EARTH_RADIUS_M * Math.cos(lat0 * DEG2RAD) * (lon - lon0) * DEG2RAD;
      const y = EARTH_RADIUS_M * (lat - lat0) * DEG2RAD;
      return { u: -omega * y, v: omega * x };
    };
    const start = { lat: lat0, lon: lon0 + 2 };
    const r0 = distanceM({ lat: lat0, lon: lon0 }, start);
    const track = computeTrack({ start, t0: T0, mode: 'steering', wind: w, stepMin: 10 });
    for (const p of track) {
      expect(Math.abs(distanceM({ lat: lat0, lon: lon0 }, p) - r0) / r0).toBeLessThan(0.03);
    }
    // Counter-clockwise: after 6 h the eye is north of the centre.
    expect(track[6].lat).toBeGreaterThan(lat0 + 1);
    expect(distanceM(start, track[24]) / 1000).toBeLessThan(25);
  });

  it('integrates backwards for past hours', () => {
    const w = uniform({ '10m': { u: 10, v: 0 }, '80m': { u: 10, v: 0 } });
    const track = computeTrack({ start: { lat: 35, lon: -95 }, t0: T0, mode: 'surface', wind: w, hoursBack: 2, hoursForward: 3 });
    expect(track.map((p) => p.leadH)).toEqual([-2, -1, 0, 1, 2, 3]);
    expect(track[0].lon).toBeLessThan(-95);
    expect(track[0].t).toBe(T0 - 2 * HOUR);
    for (let k = 1; k < track.length; k++) expect(track[k].lon).toBeGreaterThan(track[k - 1].lon);
  });

  it('blends the official NWS motion near t0 and decays it later', () => {
    const w = uniform({ '850': { u: 0, v: 10 }, '500': { u: 0, v: 10 } });
    const nws = { u: 15, v: 0 };
    const track = computeTrack({ start: { lat: 35, lon: -95 }, t0: T0, mode: 'steering', wind: w, nwsMotion: nws });
    expect(track[0].u).toBeCloseTo(15);
    expect(track[0].v).toBeCloseTo(0);
    expect(track[24].v).toBeGreaterThan(track[24].u); // model dominates by +24 h
  });

  it('continues on persistence when the eye leaves the data', () => {
    const w: LevelWind = (_l, _la, lon) => (lon < -90 ? { u: 20, v: 0 } : null);
    const track = computeTrack({ start: { lat: 35, lon: -91 }, t0: T0, mode: 'steering', wind: w });
    expect(track[24].lon).toBeGreaterThan(-80);
    expect(track[24].extrapolated).toBe(true);
  });

  it('works against a real BlendedSampler grid (spatial + temporal)', () => {
    const lats = range(24, 50, 2);
    const lons = range(-125, -66, 2);
    const times = range(0, 26, 1).map((h) => T0 - 2 * HOUR + h * HOUR);
    const g = makeGrid(lats, lons, times, { wind: () => ({ u: 20 * MS_TO_MPH, v: 0 }) });
    const s = new BlendedSampler(g);
    const track = computeTrack({
      start: { lat: 40, lon: -100 },
      t0: T0,
      mode: 'steering',
      wind: (level, lat, lon, t) => s.uvMs(lat, lon, t, level),
    });
    expect(distanceM(track[0], track[1]) / 1000).toBeCloseTo(72, 0);
  });
});

describe('track helpers', () => {
  const w = uniform({ '850': { u: 15, v: 5 }, '500': { u: 15, v: 5 } });
  const track = computeTrack({ start: { lat: 33, lon: -98 }, t0: T0, mode: 'steering', wind: w, hoursBack: 2 });

  it('positionAt interpolates between hourly points and clamps', () => {
    const p = positionAt(track, T0 + 0.5 * HOUR)!;
    const a = track.find((q) => q.leadH === 0)!;
    const b = track.find((q) => q.leadH === 1)!;
    expect(p.lat).toBeCloseTo((a.lat + b.lat) / 2, 6);
    expect(p.lon).toBeCloseTo((a.lon + b.lon) / 2, 6);
    expect(positionAt(track, T0 - 99 * HOUR)).toBe(track[0]);
    expect(positionAt(track, T0 + 99 * HOUR)).toBe(track[track.length - 1]);
    expect(positionAt([], T0)).toBeNull();
  });

  it('waypoints are +1/3/6/12/18/24 h', () => {
    expect(waypoints(track).map((p) => p.leadH)).toEqual([1, 3, 6, 12, 18, 24]);
  });

  it('cone is a closed ring that widens with lead time and contains the track', () => {
    for (const mode of ['steering', 'bunkers', 'surface'] as const) {
      const ring = buildCone(track, mode);
      expect(ring.length).toBeGreaterThan(50);
      expect(ring[0]).toEqual(ring[ring.length - 1]);
      for (const p of track.filter((q) => q.leadH >= 0)) expect(pointInRing(p.lon, p.lat, ring)).toBe(true);
      expect(coneRadiusKm(mode, 24)).toBeGreaterThan(coneRadiusKm(mode, 1));
    }
    expect(coneRadiusKm('surface', 24)).toBeGreaterThan(coneRadiusKm('steering', 24));
  });
});
