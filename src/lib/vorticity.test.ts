import { describe, expect, it } from 'vitest';
import { findEyeInField, parabolicOffset, scanVortices, snapToEye, vorticityAt, vorticityField } from './vorticity';
import { DEG2RAD } from './wind';
import { EARTH_RADIUS_M } from './geo';
import { range } from '../test/fixtures';

/** Local tangent-plane metres from a centre. */
function xy(lat: number, lon: number, lat0: number, lon0: number) {
  return {
    x: EARTH_RADIUS_M * Math.cos(lat0 * DEG2RAD) * (lon - lon0) * DEG2RAD,
    y: EARTH_RADIUS_M * (lat - lat0) * DEG2RAD,
  };
}

function fieldFrom(lats: number[], lons: number[], fn: (lat: number, lon: number) => { u: number; v: number; p?: number }) {
  const n = lats.length * lons.length;
  const u = new Float32Array(n);
  const v = new Float32Array(n);
  const p = new Float32Array(n);
  lats.forEach((lat, j) =>
    lons.forEach((lon, i) => {
      const r = fn(lat, lon);
      u[j * lons.length + i] = r.u;
      v[j * lons.length + i] = r.v;
      p[j * lons.length + i] = r.p ?? 1013;
    }),
  );
  return { u, v, p };
}

/** Gaussian cyclone: counter-clockwise swirl + pressure low centred on (lat0, lon0). */
function cyclone(lat0: number, lon0: number, radiusKm = 400, vmax = 25, depth = 20) {
  return (lat: number, lon: number) => {
    const { x, y } = xy(lat, lon, lat0, lon0);
    const r = Math.hypot(x, y);
    const R = radiusKm * 1000;
    // Rankine-like tangential profile.
    const vt = r < R ? (vmax * r) / R : (vmax * R) / r;
    const u = r > 0 ? (-vt * y) / r : 0;
    const v = r > 0 ? (vt * x) / r : 0;
    const p = 1013 - depth * Math.exp(-(r * r) / (2 * R * R));
    return { u, v, p };
  };
}

describe('relative vorticity', () => {
  const lat0 = 35;
  const lon0 = -95;
  const lats = range(32, 38, 0.5);
  const lons = range(-99, -91, 0.5);
  const nx = lons.length;

  it('solid-body counter-clockwise rotation gives zeta = 2Ω (cyclonic, positive)', () => {
    const omega = 5e-5;
    const { u, v } = fieldFrom(lats, lons, (lat, lon) => {
      const { x, y } = xy(lat, lon, lat0, lon0);
      return { u: -omega * y, v: omega * x };
    });
    const z = vorticityField(u, v, lats, lons);
    const j = lats.indexOf(lat0);
    const i = lons.indexOf(lon0);
    expect(z[j * nx + i] / (2 * omega)).toBeCloseTo(1, 1);
  });

  it('clockwise rotation is anticyclonic (negative)', () => {
    const omega = 5e-5;
    const { u, v } = fieldFrom(lats, lons, (lat, lon) => {
      const { x, y } = xy(lat, lon, lat0, lon0);
      return { u: omega * y, v: -omega * x };
    });
    const z = vorticityField(u, v, lats, lons);
    expect(z[lats.indexOf(lat0) * nx + lons.indexOf(lon0)]).toBeLessThan(-8e-5);
  });

  it('pure shear u = a·y gives zeta = -a', () => {
    const a = 2e-5;
    const { u, v } = fieldFrom(lats, lons, (lat, lon) => ({ u: a * xy(lat, lon, lat0, lon0).y, v: 0 }));
    const z = vorticityField(u, v, lats, lons);
    // Interior point away from centre: metric term u·tanφ/R is tiny.
    expect(z[3 * nx + 5] / -a).toBeCloseTo(1, 1);
  });

  it('a uniform wind has (almost) no vorticity', () => {
    const { u, v } = fieldFrom(lats, lons, () => ({ u: 10, v: 5 }));
    const z = vorticityField(u, v, lats, lons);
    for (const val of z) expect(Math.abs(val)).toBeLessThan(2e-6);
  });

  it('point sampler version matches the analytic value', () => {
    const omega = 4e-5;
    const uv = (lat: number, lon: number) => {
      const { x, y } = xy(lat, lon, lat0, lon0);
      return { u: -omega * y, v: omega * x };
    };
    expect(vorticityAt(uv, lat0, lon0) / (2 * omega)).toBeCloseTo(1, 2);
    expect(vorticityAt(() => null, lat0, lon0)).toBeNaN();
  });
});

describe('parabolicOffset', () => {
  it('finds the vertex of a parabola', () => {
    // f(x) = (x - 0.3)^2 at x = -1, 0, 1
    const f = (x: number) => (x - 0.3) ** 2;
    expect(parabolicOffset(f(-1), f(0), f(1))).toBeCloseTo(0.3, 9);
    expect(parabolicOffset(1, 1, 1)).toBe(0);
  });
});

describe('scanVortices', () => {
  const lats = range(24, 50, 1);
  const lons = range(-125, -66, 1);
  it('finds a spinning low and refines its centre off-grid', () => {
    const { u, v, p } = fieldFrom(lats, lons, cyclone(38.4, -96.6));
    const found = scanVortices({ lats, lons, u, v, pressure: p });
    expect(found.length).toBeGreaterThan(0);
    const top = found[0];
    expect(Math.abs(top.lat - 38.4)).toBeLessThan(0.5);
    expect(Math.abs(top.lon - -96.6)).toBeLessThan(0.5);
    expect(top.zeta).toBeGreaterThan(5e-5);
    expect(top.isPressureMin).toBe(true);
    expect(top.depth).toBeGreaterThan(0);
  });
  it('ranks the stronger of two systems first and ignores anticyclones', () => {
    const strong = cyclone(42, -85, 350, 35, 28);
    const weak = cyclone(31, -110, 350, 12, 6);
    const high = cyclone(36, -100, 400, -20, -15); // clockwise + high pressure
    const { u, v, p } = fieldFrom(lats, lons, (la, lo) => {
      const a = strong(la, lo);
      const b = weak(la, lo);
      const c = high(la, lo);
      return { u: a.u + b.u + c.u, v: a.v + b.v + c.v, p: a.p + b.p + c.p - 2 * 1013 };
    });
    const found = scanVortices({ lats, lons, u, v, pressure: p });
    expect(found.length).toBeGreaterThanOrEqual(2);
    expect(Math.abs(found[0].lat - 42)).toBeLessThan(0.6);
    expect(Math.abs(found[0].lon - -85)).toBeLessThan(0.6);
    expect(found.some((c) => Math.abs(c.lat - 31) < 0.8 && Math.abs(c.lon - -110) < 0.8)).toBe(true);
    expect(found.some((c) => Math.abs(c.lat - 36) < 2 && Math.abs(c.lon - -100) < 2)).toBe(false);
  });
  it('returns nothing for a calm, flat field', () => {
    const { u, v, p } = fieldFrom(lats, lons, () => ({ u: 0, v: 0, p: 1013 }));
    expect(scanVortices({ lats, lons, u, v, pressure: p })).toEqual([]);
  });
});

describe('snap to eye', () => {
  const eye = { lat: 36.2, lon: -97.4 };
  const field = cyclone(eye.lat, eye.lon, 120, 30, 15);
  const probe = (lat: number, lon: number) => {
    const uv = (la: number, lo: number) => field(la, lo);
    return { zeta: vorticityAt(uv, lat, lon, 0.1), pressure: field(lat, lon).p };
  };

  it('snaps a nearby pin into the vortex eye', () => {
    const fix = findEyeInField(probe, { lat: 35.4, lon: -96.1 }, 2.5);
    expect(Math.abs(fix.lat - eye.lat)).toBeLessThan(0.2);
    expect(Math.abs(fix.lon - eye.lon)).toBeLessThan(0.2);
    expect(['vorticity', 'pressure']).toContain(fix.method);
    expect(fix.pressure).toBeLessThan(1000);
  });
  it('stays put when there is no rotation', () => {
    const flat = () => ({ zeta: 0, pressure: 1013 });
    const fix = findEyeInField(flat, { lat: 40, lon: -90 });
    expect(fix).toMatchObject({ lat: 40, lon: -90, method: 'none' });
  });
  it('prefers a nearby NWS severe cell centroid', () => {
    const cells = [{ lat: 45, lon: -80 }, { lat: 35.6, lon: -96.4 }];
    const fix = snapToEye(probe, { lat: 35.4, lon: -96.1 }, cells, 2.5);
    expect(fix.method).toBe('nws-cell');
    expect(fix.cellIndex).toBe(1);
    expect(fix.lat).toBe(35.6);
  });
  it('falls back to the field when cells are far away', () => {
    const fix = snapToEye(probe, { lat: 35.4, lon: -96.1 }, [{ lat: 45, lon: -80 }], 2.5);
    expect(fix.method).not.toBe('nws-cell');
    expect(Math.abs(fix.lat - eye.lat)).toBeLessThan(0.2);
  });
});
