import { describe, expect, it } from 'vitest';
import { compass16, fmtBearing, fromMph, normDeg, uvToWind, windToUV } from './wind';
import { advect, bearingDeg, destination, distanceM, wrapLon } from './geo';

describe('windToUV (meteorological FROM direction)', () => {
  it('westerly wind (from 270°) blows toward the east', () => {
    const { u, v } = windToUV(10, 270);
    expect(u).toBeCloseTo(10, 9);
    expect(v).toBeCloseTo(0, 9);
  });
  it('northerly wind (from 0°) blows toward the south', () => {
    const { u, v } = windToUV(10, 0);
    expect(u).toBeCloseTo(0, 9);
    expect(v).toBeCloseTo(-10, 9);
  });
  it('easterly (90°) blows west, southerly (180°) blows north', () => {
    expect(windToUV(10, 90).u).toBeCloseTo(-10, 9);
    expect(windToUV(10, 180).v).toBeCloseTo(10, 9);
  });
  it('southwesterly (225°) has positive u and v of equal size', () => {
    const { u, v } = windToUV(Math.SQRT2 * 10, 225);
    expect(u).toBeCloseTo(10, 9);
    expect(v).toBeCloseTo(10, 9);
  });
  it('round-trips through uvToWind for all directions', () => {
    for (let d = 0; d < 360; d += 7.5) {
      const { u, v } = windToUV(23.5, d);
      const back = uvToWind(u, v);
      expect(back.speed).toBeCloseTo(23.5, 9);
      expect(Math.abs(normDeg(back.fromDeg - d + 180) - 180)).toBeLessThan(1e-9);
      expect(normDeg(back.towardDeg - back.fromDeg)).toBeCloseTo(180, 9);
    }
  });
  it('calm wind gives zero speed', () => {
    expect(uvToWind(0, 0)).toEqual({ speed: 0, fromDeg: 0, towardDeg: 0 });
  });
});

describe('unit + compass helpers', () => {
  it('converts mph to kts and m/s', () => {
    expect(fromMph(100, 'mph')).toBe(100);
    expect(fromMph(100, 'kts')).toBeCloseTo(86.8976, 3);
    expect(fromMph(100, 'ms')).toBeCloseTo(44.704, 6);
  });
  it('names 16-point compass bearings', () => {
    expect(compass16(0)).toBe('N');
    expect(compass16(64)).toBe('ENE');
    expect(compass16(359)).toBe('N');
    expect(compass16(-90)).toBe('W');
    expect(compass16(202.5)).toBe('SSW');
  });
  it('formats 3-digit bearings', () => {
    expect(fmtBearing(64)).toBe('064');
    expect(fmtBearing(360)).toBe('000');
    expect(fmtBearing(-1)).toBe('359');
  });
});

describe('spherical geometry', () => {
  it('one degree of latitude is ~111.2 km', () => {
    expect(distanceM({ lat: 40, lon: -90 }, { lat: 41, lon: -90 }) / 1000).toBeCloseTo(111.19, 1);
  });
  it('destination and bearing are consistent', () => {
    const a = { lat: 35, lon: -97 };
    const b = destination(a, 64, 250_000);
    expect(distanceM(a, b)).toBeCloseTo(250_000, -1);
    expect(bearingDeg(a, b)).toBeCloseTo(64, 6);
  });
  it('advect moves along the velocity vector and backwards for negative dt', () => {
    const a = { lat: 30, lon: -90 };
    const f = advect(a, 10, 0, 3600);
    expect(f.lon).toBeGreaterThan(a.lon);
    expect(distanceM(a, f)).toBeCloseTo(36_000, -1);
    const b = advect(a, 10, 0, -3600);
    expect(b.lon).toBeLessThan(a.lon);
  });
  it('wraps longitude', () => {
    expect(wrapLon(190)).toBeCloseTo(-170);
    expect(wrapLon(-181)).toBeCloseTo(179);
  });
});
