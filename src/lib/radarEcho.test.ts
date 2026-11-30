import { describe, expect, it } from 'vitest';
import {
  MIN_ECHO_FRACTION,
  echoPatch,
  echoSampleFromPatch,
  lonLatToTile,
  metresPerPixel,
  tileWindow,
  zoomForRadius,
} from './radarEcho';

function disc(size: number, cx: number, cy: number, r: number, alpha = 200): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r) rgba[(y * size + x) * 4 + 3] = alpha;
    }
  }
  return rgba;
}

describe('lonLatToTile', () => {
  it('maps the whole world to tile 0/0 at zoom 0', () => {
    const t = lonLatToTile(0, 0, 0);
    expect(t).toEqual({ x: 0, y: 0, fx: 0.5, fy: 0.5 });
  });

  it('maps Greenwich/equator to the north-west corner of the south-east tile at z1', () => {
    expect(lonLatToTile(0, 0, 1)).toEqual({ x: 1, y: 1, fx: 0, fy: 0 });
  });

  it('puts the eastern hemisphere east and the north above the equator', () => {
    expect(lonLatToTile(-90, 0, 1).x).toBe(0);
    expect(lonLatToTile(90, 0, 1).x).toBe(1);
    expect(lonLatToTile(0, 45, 1).y).toBe(0);
    expect(lonLatToTile(0, -45, 1).y).toBe(1);
  });
});

describe('tileWindow', () => {
  it('centres the disc inside the composite, not on the tile index', () => {
    // Tile 3/6 at zoom 4 with a disc that stays inside that single tile.
    const win = tileWindow({ x: 3, y: 6, fx: 0.888, fy: 0.166 }, 6);
    expect(win).toMatchObject({ x0: 3, y0: 6, cols: 1, rows: 1 });
    expect(win.cx).toBeCloseTo(0.888 * 256, 6);
    expect(win.cy).toBeCloseTo(0.166 * 256, 6);
    expect(win.cx).toBeGreaterThanOrEqual(0);
    expect(win.cx).toBeLessThanOrEqual(255);
  });

  it('re-adds trimmed tiles so a disc near a corner lands in the right cell', () => {
    const win = tileWindow({ x: 3, y: 6, fx: 0.99, fy: 0.01 }, 20);
    expect(win.cols).toBe(2);
    expect(win.rows).toBeGreaterThanOrEqual(1);
    const localPx = 0.99 * 256;
    expect(win.cx).toBeCloseTo((3 - win.x0) * 256 + localPx, 6);
    expect(win.cx).toBeGreaterThanOrEqual(0);
    expect(win.cx).toBeLessThanOrEqual(win.cols * 256);
    expect(win.cy).toBeGreaterThanOrEqual(0);
  });
});

describe('metresPerPixel', () => {
  it('matches the web-mercator constant at the equator, zoom 0', () => {
    expect(metresPerPixel(0, 0)).toBeCloseTo(156_543.03, 1);
  });

  it('halves per zoom level', () => {
    expect(metresPerPixel(40, 6) / metresPerPixel(40, 7)).toBeCloseTo(2, 6);
  });
});

describe('zoomForRadius', () => {
  it('picks a zoom where the disc fits the requested pixel radius', () => {
    const z = zoomForRadius(40, 80, 44);
    const px = (80_000 / metresPerPixel(40, z));
    expect(px).toBeGreaterThan(20);
    expect(px).toBeLessThan(90);
  });
});

describe('echoPatch', () => {
  const size = 64;
  const cx = 32;
  const cy = 32;

  it('reports coverage and an alpha centroid inside the disc', () => {
    const rgba = disc(size, 40, 32, 8);
    const p = echoPatch(rgba, size, size, cx, cy, 20);
    expect(p.count).toBeGreaterThan(0);
    expect(p.fraction).toBeGreaterThan(MIN_ECHO_FRACTION);
    expect(p.fraction).toBeLessThan(1);
    // Blob sits 8 px east of the centre: the centroid must carry the sign.
    expect(p.dxPx).toBeGreaterThan(5);
    expect(Math.abs(p.dyPx)).toBeLessThan(1);
  });

  it('treats a transparent tile as no echo', () => {
    const p = echoPatch(new Uint8ClampedArray(size * size * 4), size, size, cx, cy, 20);
    expect(p.count).toBe(0);
    expect(p.fraction).toBe(0);
    expect(p.dxPx).toBe(0);
    expect(p.samples).toBeGreaterThan(0);
  });

  it('ignores echo outside the sampling disc', () => {
    const rgba = disc(size, 4, 4, 3);
    const p = echoPatch(rgba, size, size, cx, cy, 10);
    expect(p.count).toBe(0);
  });
});

describe('echoSampleFromPatch', () => {
  const at = { lat: 40, lon: -100 };

  it('converts a pixel offset to km and bearing', () => {
    const zoom = 8;
    const mpp = metresPerPixel(at.lat, zoom);
    const s = echoSampleFromPatch({ fraction: 0.4, dxPx: 10, dyPx: 0, count: 40, samples: 100 }, at, zoom);
    expect(s.hasEcho).toBe(true);
    expect(s.shiftKm).toBeCloseTo((10 * mpp) / 1000, 6);
    expect(s.shiftBearing).toBeCloseTo(90, 6);
  });

  it('reads a northward offset as bearing 0', () => {
    const s = echoSampleFromPatch({ fraction: 0.4, dxPx: 0, dyPx: -10, count: 40, samples: 100 }, at, 8);
    expect(s.shiftBearing).toBeCloseTo(0, 6);
  });

  it('reports no echo below the coverage floor', () => {
    const s = echoSampleFromPatch({ fraction: MIN_ECHO_FRACTION / 4, dxPx: 10, dyPx: 10, count: 1, samples: 100 }, at, 8);
    expect(s.hasEcho).toBe(false);
    expect(s.shiftKm).toBe(0);
  });
});
