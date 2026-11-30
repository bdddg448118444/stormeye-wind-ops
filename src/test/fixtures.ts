// Synthetic grids for unit tests.
import { LEVELS, type LevelKey, type WindGrid } from '../lib/grid';

export interface FieldFns {
  /** u/v in mph. */
  wind?: (level: LevelKey, lat: number, lon: number, t: number) => { u: number; v: number };
  pressure?: (lat: number, lon: number, t: number) => number;
  gust?: (lat: number, lon: number, t: number) => number;
  cape?: (lat: number, lon: number, t: number) => number;
  precip?: (lat: number, lon: number, t: number) => number;
}

export function makeGrid(lats: number[], lons: number[], times: number[], fns: FieldFns = {}): WindGrid {
  const nx = lons.length;
  const ny = lats.length;
  const n = nx * ny;
  const mk = (f?: (lat: number, lon: number, t: number) => number) =>
    times.map((t) => {
      const a = new Float32Array(n);
      for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) a[j * nx + i] = f ? f(lats[j], lons[i], t) : 0;
      return a;
    });
  const wind = {} as WindGrid['wind'];
  for (const level of LEVELS) {
    wind[level] = {
      u: mk((la, lo, t) => fns.wind?.(level, la, lo, t).u ?? 0),
      v: mk((la, lo, t) => fns.wind?.(level, la, lo, t).v ?? 0),
    };
  }
  return {
    lats,
    lons,
    nx,
    ny,
    times,
    wind,
    gust: mk(fns.gust),
    pressure: mk(fns.pressure ?? (() => 1013)),
    precip: mk(fns.precip),
    cape: mk(fns.cape),
  };
}

export function range(start: number, end: number, step: number): number[] {
  const out: number[] = [];
  for (let x = start; x <= end + 1e-9; x += step) out.push(Math.round(x * 1e6) / 1e6);
  return out;
}

export const HOUR = 3_600_000;

/** Ray-casting point-in-polygon on [lon, lat] rings. */
export function pointInRing(lon: number, lat: number, ring: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
