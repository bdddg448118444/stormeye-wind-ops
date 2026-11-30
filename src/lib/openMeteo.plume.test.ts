// Accuracy-pass regressions: wider plume grid at the same quota, precip in
// the plume variables, raw-response trimming for the release-day archive.
import { describe, expect, it } from 'vitest';
import {
  CONUS_GRID,
  GFS_HOURLY,
  PLUME_GFS_HOURLY,
  PLUME_GRID,
  parseGfsResponse,
  plumeAxes,
  trimGfsRaw,
} from './openMeteo';
import { BlendedSampler, gridBounds } from './grid';
import { makeGrid, range, HOUR } from '../test/fixtures';

describe('plume grid coverage', () => {
  it('fits within the Open-Meteo 600 weighted calls/min cold-load budget', () => {
    expect(PLUME_GRID.nx * PLUME_GRID.ny).toBe(198);
    const { lats, lons } = plumeAxes();
    expect(lats).toHaveLength(11);
    expect(lons).toHaveLength(18);
    // 16 hourly variables (snowfall added) -> 1.6x Open-Meteo weight per location.
    expect(PLUME_GFS_HOURLY).toHaveLength(16);
    const weight = Math.max(1, PLUME_GFS_HOURLY.length / 10);
    const cube = Math.ceil(198 * weight); // 317
    const micro = Math.ceil(25 * weight); // 40
    const hud = Math.ceil(77 * Math.max(1, GFS_HOURLY.length / 10)); // 14 vars -> 108
    // Ensemble (ECMWF + GEM, 77+9 pts each, 8 vars = 1x) loads on-demand via toggle.
    const coldLoad = cube + micro + hud;
    expect(cube).toBe(317);
    expect(micro).toBe(40);
    expect(hud).toBe(108);
    expect(coldLoad).toBe(465);
    expect(coldLoad).toBeLessThan(600);
  });

  it('covers Mexico, the Gulf, southern Canada and the western Atlantic', () => {
    const b = gridBounds(plumeAxes());
    const inside = (lat: number, lon: number) => lat >= b.south && lat <= b.north && lon >= b.west && lon <= b.east;
    expect(inside(19.4, -99.1)).toBe(true); // Mexico City
    expect(inside(25, -90)).toBe(true); // Gulf of Mexico
    expect(inside(53.5, -113.5)).toBe(true); // Edmonton
    expect(inside(32.3, -64.8)).toBe(true); // Bermuda
    expect(inside(40.83, -91.28)).toBe(true); // IAAAP
  });

  it('leaves the national HUD grid untouched', () => {
    expect(CONUS_GRID).toEqual({ south: 24, north: 50, ny: 7, west: -125, east: -66, nx: 11 });
  });

  it('requests precipitation and PBL depth with the plume winds', () => {
    expect(PLUME_GFS_HOURLY).toContain('precipitation');
    expect(PLUME_GFS_HOURLY).toContain('boundary_layer_height');
  });

  it('requests radiation, cloud cover and 850 hPa vertical velocity for stability and rise', () => {
    expect(PLUME_GFS_HOURLY).toContain('shortwave_radiation');
    expect(PLUME_GFS_HOURLY).toContain('cloud_cover');
    expect(PLUME_GFS_HOURLY).toContain('vertical_velocity_850hPa');
  });

  it('requests snowfall for snow scavenging', () => {
    expect(PLUME_GFS_HOURLY).toContain('snowfall');
    expect(GFS_HOURLY as readonly string[]).not.toContain('snowfall');
  });
});

describe('parseGfsResponse plume stability fields', () => {
  const times = Array.from({ length: 3 }, (_, i) => new Date(Date.UTC(2026, 10, 25, 12 + i)).toISOString().slice(0, 16));
  const loc = (k: number, extra = true) => ({
    utc_offset_seconds: 0,
    elevation: 200 + k,
    hourly: {
      time: times,
      wind_speed_10m: times.map(() => 10),
      wind_direction_10m: times.map(() => 270),
      ...(extra
        ? {
            shortwave_radiation: times.map((_, i) => 100 * (i + 1) + k),
            cloud_cover: times.map(() => 40 + k),
            vertical_velocity_850hPa: times.map((_, i) => (i === 1 ? null : 0.05 * (k + 1))),
            snowfall: times.map((_, i) => (i === 2 ? -0.1 : 0.4 * (k + 1))),
          }
        : {}),
    },
  });

  it('parses shortwave, cloud cover, w850 and elevation per node', () => {
    const g = parseGfsResponse([loc(0), loc(1)], [40], [-91, -90]);
    expect(g.shortwave?.[0][0]).toBeCloseTo(100, 5);
    expect(g.shortwave?.[2][1]).toBeCloseTo(301, 5);
    expect(g.cloudCover?.[0][1]).toBeCloseTo(41, 5);
    expect(g.w850?.[0][1]).toBeCloseTo(0.1, 5);
    expect(Number.isNaN(g.w850?.[1][0])).toBe(true);
    expect(Array.from(g.elevation ?? [])).toEqual([200, 201]);
    expect(g.snowfall?.[0][0]).toBeCloseTo(0.4, 5);
    expect(g.snowfall?.[0][1]).toBeCloseTo(0.8, 5);
  });

  it('leaves the optional fields undefined when the feed omits them (HUD grid)', () => {
    const g = parseGfsResponse([{ ...loc(0, false), elevation: undefined }], [40], [-91]);
    expect(g.shortwave).toBeUndefined();
    expect(g.cloudCover).toBeUndefined();
    expect(g.w850).toBeUndefined();
    expect(g.elevation).toBeUndefined();
    expect(g.snowfall).toBeUndefined();
    const s = new BlendedSampler(g);
    expect(s.snowfallCmH(40, -91, Date.UTC(2026, 10, 25, 12))).toBeNull();
    expect(s.shortwaveWm2(40, -91, Date.UTC(2026, 10, 25, 12))).toBeNull();
    expect(s.cloudCoverPct(40, -91, Date.UTC(2026, 10, 25, 12))).toBeNull();
    expect(s.w850Ms(40, -91, Date.UTC(2026, 10, 25, 12))).toBeNull();
  });

  it('BlendedSampler interpolates them in space and time', () => {
    const g = parseGfsResponse([loc(0), loc(1)], [40], [-91, -90]);
    const s = new BlendedSampler(g);
    const t = Date.UTC(2026, 10, 25, 12, 30);
    expect(s.shortwaveWm2(40, -90.5, t)).toBeCloseTo(150.5, 3);
    expect(s.cloudCoverPct(40, -90.5, t)).toBeCloseTo(40.5, 3);
    expect(s.w850Ms(40, -91, Date.UTC(2026, 10, 25, 12))).toBeCloseTo(0.05, 5);
    expect(s.shortwaveWm2(10, -90.5, t)).toBeNull();
    expect(s.snowfallCmH(40, -90.5, Date.UTC(2026, 10, 25, 12))).toBeCloseTo(0.6, 4);
    // Never negative, and null outside the grid.
    expect(s.snowfallCmH(40, -91, Date.UTC(2026, 10, 25, 14))).toBe(0);
    expect(s.snowfallCmH(10, -90.5, t)).toBeNull();
  });
});

describe('trimGfsRaw', () => {
  const times = Array.from({ length: 10 }, (_, i) => new Date(Date.UTC(2026, 10, 25, i)).toISOString().slice(0, 16));
  const loc = (k: number) => ({
    utc_offset_seconds: 0,
    hourly: {
      time: times,
      wind_speed_10m: times.map((_, i) => 10 + i + k),
      wind_direction_10m: times.map(() => 270),
      precipitation: times.map((_, i) => i / 10),
    },
  });

  it('keeps only the requested window, in point order', () => {
    const from = Date.UTC(2026, 10, 25, 3);
    const to = Date.UTC(2026, 10, 25, 6);
    const trimmed = trimGfsRaw([loc(0), loc(100)], from, to);
    const g = parseGfsResponse(trimmed, [40], [-91, -90]);
    expect(g.times).toEqual([3, 4, 5, 6].map((h) => Date.UTC(2026, 10, 25, h)));
    expect(g.precip.map((p) => p[0])).toEqual([0.3, 0.4, 0.5, 0.6].map((x) => Math.fround(x)));
    // Second point keeps its own values (wind 10+i+100 mph from the west).
    expect(g.wind['10m'].u[0][1]).toBeGreaterThan(g.wind['10m'].u[0][0]);
  });

  it('accepts a single-object response', () => {
    const out = trimGfsRaw(loc(0), Date.UTC(2026, 10, 25, 8), Date.UTC(2026, 10, 26));
    expect((out[0] as { hourly: { time: string[] } }).hourly.time).toEqual(times.slice(8));
  });
});

describe('BlendedSampler.precipMmH', () => {
  const t = [0, HOUR];
  const national = makeGrid(range(30, 50, 5), range(-110, -80, 5), t, { precip: () => 2 });
  const micro = makeGrid(range(39, 43, 0.5), range(-93, -89, 0.5), t, { precip: () => 6 });

  it('blends the micro grid over the national grid like blhM', () => {
    const s = new BlendedSampler(national, micro);
    expect(s.precipMmH(41, -91, 0)).toBeCloseTo(6, 5);
    expect(s.precipMmH(35, -100, 0)).toBeCloseTo(2, 5);
  });

  it('is null outside the data and never negative', () => {
    const neg = makeGrid(range(30, 50, 5), range(-110, -80, 5), t, { precip: () => -0.4 });
    expect(new BlendedSampler(national).precipMmH(10, -100, 0)).toBeNull();
    expect(new BlendedSampler(neg).precipMmH(40, -100, 0)).toBe(0);
  });
});
