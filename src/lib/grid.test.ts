import { describe, expect, it } from 'vitest';
import {
  axisIndex,
  bilinear,
  BlendedSampler,
  buildFrameField,
  microAxes,
  microWeight,
  samplePoint,
  sampleSeries,
  timeBracket,
} from './grid';
import { HOUR, makeGrid, range } from '../test/fixtures';

describe('axisIndex', () => {
  const axis = [24, 28, 32, 36];
  it('returns fractional indices inside the axis', () => {
    expect(axisIndex(axis, 24)).toBe(0);
    expect(axisIndex(axis, 30)).toBeCloseTo(1.5);
    expect(axisIndex(axis, 36)).toBe(3);
  });
  it('returns -1 outside', () => {
    expect(axisIndex(axis, 23.9)).toBe(-1);
    expect(axisIndex(axis, 36.1)).toBe(-1);
  });
});

describe('bilinear', () => {
  const nx = 3;
  const ny = 3;
  // f = 2i + 3j is reproduced exactly by bilinear interpolation.
  const f = new Float32Array(9).map((_, k) => 2 * (k % nx) + 3 * Math.floor(k / nx));
  it('is exact for linear fields', () => {
    expect(bilinear(f, nx, ny, 0.5, 0.5)).toBeCloseTo(2.5);
    expect(bilinear(f, nx, ny, 1.25, 1.75)).toBeCloseTo(2 * 1.25 + 3 * 1.75);
    expect(bilinear(f, nx, ny, 2, 2)).toBeCloseTo(10);
  });
  it('renormalises over valid corners when some are NaN', () => {
    const g = Float32Array.from([1, NaN, 3, 5]);
    expect(bilinear(g, 2, 2, 0.5, 0.5)).toBeCloseTo((1 + 3 + 5) / 3);
    expect(bilinear(Float32Array.from([NaN, NaN, NaN, NaN]), 2, 2, 0.5, 0.5)).toBeNaN();
  });
});

describe('timeBracket', () => {
  const times = [0, HOUR, 2 * HOUR];
  it('brackets and weights interior times', () => {
    expect(timeBracket(times, 1.25 * HOUR)).toEqual({ i0: 1, i1: 2, w: 0.25 });
  });
  it('clamps outside the range', () => {
    expect(timeBracket(times, -5)).toEqual({ i0: 0, i1: 0, w: 0 });
    expect(timeBracket(times, 9 * HOUR)).toEqual({ i0: 2, i1: 2, w: 0 });
  });
  it('handles non-uniform time axes (e.g. 1h then 6h MET Norway) identically to linear scan', () => {
    const nonUniform = [0, HOUR, 2 * HOUR, 3 * HOUR, 9 * HOUR, 15 * HOUR, 21 * HOUR];
    expect(timeBracket(nonUniform, 0.5 * HOUR)).toEqual({ i0: 0, i1: 1, w: 0.5 });
    expect(timeBracket(nonUniform, 2 * HOUR)).toEqual({ i0: 2, i1: 3, w: 0 });
    expect(timeBracket(nonUniform, 6 * HOUR)).toEqual({ i0: 3, i1: 4, w: 0.5 });
    expect(timeBracket(nonUniform, 18 * HOUR)).toEqual({ i0: 5, i1: 6, w: 0.5 });
  });
});

describe('space + time interpolation of a grid', () => {
  const lats = range(30, 40, 2.5);
  const lons = range(-100, -90, 2.5);
  const times = [0, HOUR, 2 * HOUR];
  // u varies linearly in lon, lat and time → interpolation must be exact.
  const g = makeGrid(lats, lons, times, {
    wind: (_l, lat, lon, t) => ({ u: lon + 100 + 2 * (lat - 30) + (10 * t) / HOUR, v: -5 }),
    pressure: (lat) => 1000 + lat,
  });
  it('interpolates bilinearly in space and linearly in time', () => {
    const s = samplePoint(g, 33.3, -96.1, 1.5 * HOUR, '850')!;
    expect(s.u).toBeCloseTo(-96.1 + 100 + 2 * 3.3 + 15, 4);
    expect(s.v).toBeCloseTo(-5, 6);
    expect(s.speed).toBeCloseTo(Math.hypot(s.u, s.v), 6);
    expect(s.pressure).toBeCloseTo(1033.3, 3);
  });
  it('returns null / NaN outside the grid', () => {
    expect(samplePoint(g, 45, -95, 0, '10m')).toBeNull();
    expect(sampleSeries(g, g.pressure, 35, -120, 0)).toBeNaN();
  });
});

describe('micro-grid blending', () => {
  const times = [0, HOUR];
  const national = makeGrid(range(25, 45, 5), range(-110, -80, 5), times, {
    wind: () => ({ u: 10, v: 0 }),
    pressure: () => 1012,
  });
  const ax = microAxes(35, -95);
  const micro = makeGrid(ax.lats, ax.lons, times, {
    wind: () => ({ u: 30, v: 0 }),
    pressure: () => 990,
  });
  const sampler = new BlendedSampler(national, micro);

  it('builds a 7x7 micro-grid at 0.7° spacing', () => {
    expect(ax.lats).toHaveLength(7);
    expect(ax.lons).toHaveLength(7);
    expect(ax.lats[0]).toBeCloseTo(32.9);
    expect(ax.lats[6]).toBeCloseTo(37.1);
    expect(ax.lons[1] - ax.lons[0]).toBeCloseTo(0.7);
  });
  it('weights the micro-grid fully inside, tapering to 0 at its edge', () => {
    expect(microWeight(micro, 35, -95)).toBe(1);
    expect(microWeight(micro, 32.9, -95)).toBe(0);
    expect(microWeight(micro, 32.9 + 0.35, -95)).toBeCloseTo(0.5, 6);
    expect(microWeight(micro, 30, -95)).toBe(0);
  });
  it('uses micro values inside, national outside, a mix on the rim', () => {
    expect(sampler.sample(35, -95, 0, '10m')!.u).toBeCloseTo(30);
    expect(sampler.sample(35, -95, 0, '10m')!.pressure).toBeCloseTo(990);
    expect(sampler.sample(40, -95, 0, '10m')!.u).toBeCloseTo(10);
    expect(sampler.sample(32.9 + 0.35, -95, 0, '10m')!.u).toBeCloseTo(20, 4);
  });
  it('converts to m/s for physics', () => {
    expect(sampler.uvMs(40, -95, 0, '10m')!.u).toBeCloseTo(4.4704, 4);
  });
  it('frame field matches the full sampler', () => {
    const frame = buildFrameField(sampler, 0.5 * HOUR, '850');
    const out = new Float64Array(2);
    for (const [lat, lon] of [[35, -95], [33.1, -94], [40, -100], [36.95, -96.9]]) {
      expect(frame.uv(lat, lon, out)).toBe(true);
      const s = sampler.sample(lat, lon, 0.5 * HOUR, '850')!;
      expect(out[0]).toBeCloseTo(s.u, 4);
      expect(out[1]).toBeCloseTo(s.v, 4);
    }
    expect(frame.uv(10, -95, out)).toBe(false);
  });
  it('supports micro-grids outside CONUS (e.g. Puerto Rico / Hawaii) and clamps extreme coordinates', () => {
    const prAx = microAxes(18.45, -66.1);
    const prMicro = makeGrid(prAx.lats, prAx.lons, times, {
      wind: () => ({ u: -18, v: 6 }),
      pressure: () => 1004,
    });
    const prSampler = new BlendedSampler(national, prMicro);
    expect(prSampler.bounds.south).toBeLessThan(20);
    expect(prSampler.bounds.east).toBeGreaterThan(-65);
    expect(prSampler.sample(18.45, -66.1, 0, '850')!.u).toBeCloseTo(-18);
    expect(prSampler.uvMs(18.45, -66.1, 0, '850')!.u).toBeCloseTo(-18 * 0.44704, 3);

    const polar = microAxes(89.5, 179.5);
    expect(Math.max(...polar.lats)).toBeLessThanOrEqual(85);
    expect(Math.max(...polar.lons)).toBeLessThanOrEqual(179.9);
  });
});
