import { describe, expect, it } from 'vitest';
import { DEFAULT_URL_STATE, parseLatLon, parseUrlState, serializeUrlState, type UrlState } from './urlState';
import { buildGfsUrl, chunkGridPoints, conusAxes, GFS_HOURLY, gridPoints, parseGfsResponse, PLUME_GFS_HOURLY } from './openMeteo';

describe('URL query state', () => {
  it('round-trips a locked eye', () => {
    const s: UrlState = {
      eye: { lat: 41.234567, lon: -91.456789 },
      label: 'Tornado Warning – Muscatine, IA',
      mode: 'bunkers',
      level: '500',
      follow: true,
      radar: 'loop',
      states: false,
      plume: true,
      plumeHour: 72,
    };
    const q = serializeUrlState(s);
    expect(q).toContain('eye=41.2346%2C-91.4568');
    expect(q).toContain('follow=1');
    expect(q).toContain('states=0');
    expect(q).toContain('plume=1');
    expect(q).toContain('ph=72');
    const back = parseUrlState(`?${q}`);
    expect(back).toEqual({ ...s, eye: { lat: 41.2346, lon: -91.4568 } });
  });
  it('omits eye/label/follow when not set', () => {
    const q = serializeUrlState(DEFAULT_URL_STATE);
    expect(q).not.toContain('eye=');
    expect(q).not.toContain('label=');
    expect(q).not.toContain('follow=');
    expect(q).not.toContain('states=');
    expect(parseUrlState(q)).toEqual(DEFAULT_URL_STATE);
  });
  it('falls back to defaults for invalid values', () => {
    const s = parseUrlState('?eye=999,5&label=x&mode=warp&level=1000&radar=sat&follow=yes');
    expect(s).toEqual(DEFAULT_URL_STATE);
  });
  it('keeps state boundaries on unless explicitly turned off', () => {
    expect(parseUrlState('?states=0').states).toBe(false);
    expect(parseUrlState('?states=false').states).toBe(false);
    expect(parseUrlState('?states=1').states).toBe(true);
    expect(parseUrlState('?states=junk').states).toBe(true);
    expect(parseUrlState('?eye=41.49,-99.78&level=250').states).toBe(true);
    expect(parseUrlState(`?${serializeUrlState({ ...DEFAULT_URL_STATE, states: false })}`).states).toBe(false);
  });
  it('parses and clamps the plume hour', () => {
    expect(parseUrlState('?plume=1&ph=72')).toMatchObject({ plume: true, plumeHour: 72 });
    expect(parseUrlState('?plume=true&ph=999').plumeHour).toBe(168);
    expect(parseUrlState('?plume=1&ph=-4').plumeHour).toBe(0);
    expect(parseUrlState('?plume=1&ph=junk').plumeHour).toBe(0);
    expect(parseUrlState('?plume=0&ph=24').plume).toBe(false);
    expect(parseUrlState('?plume=1&plumeHour=24')).toMatchObject({ plume: true, plumeHour: 24 });
    expect(parseUrlState('?plume=1&ph=12&plumeHour=24').plumeHour).toBe(12);
  });
  it('round-trips custom plume start time and custom source', () => {
    const s: UrlState = {
      ...DEFAULT_URL_STATE,
      plume: true,
      plumeHour: 24,
      plumeStart: Date.UTC(2026, 10, 25, 15, 0),
      plumeSource: { lat: 41.5868, lon: -93.625, label: 'Des Moines, IA' },
    };
    const q = serializeUrlState(s);
    expect(q).toContain('pt=');
    expect(q).toContain('ps=41.5868%2C-93.625');
    expect(parseUrlState(`?${q}`)).toEqual(s);
  });
  it('round-trips pm=all for the 5-material overlay', () => {
    const s: UrlState = { ...DEFAULT_URL_STATE, plume: true, plumeCompareAll: true };
    const q = serializeUrlState(s);
    expect(q).toContain('pm=all');
    expect(parseUrlState(`?${q}`)).toMatchObject({ plume: true, plumeCompareAll: true });
    expect(parseUrlState('?plume=1&pm=du')).toMatchObject({ plume: true, plumeMaterial: 'du' });
    expect(parseUrlState('?plume=1&pm=du').plumeCompareAll).toBeUndefined();
  });
  it('rejects out-of-range pt timestamps so crafted links cannot throw Invalid time value', () => {
    expect(parseUrlState('?plume=1&pt=1e20').plumeStart).toBeUndefined();
    expect(parseUrlState('?plume=1&pt=99999999999999999').plumeStart).toBeUndefined();
    expect(parseUrlState('?plume=1&pt=1').plumeStart).toBeUndefined();
    expect(parseUrlState('?plume=1&pt=-5000').plumeStart).toBeUndefined();
    expect(parseUrlState('?plume=1&pt=Infinity').plumeStart).toBeUndefined();
  });
  it('parses an empty string', () => {
    expect(parseUrlState('')).toEqual(DEFAULT_URL_STATE);
  });
});

describe('parseLatLon', () => {
  it.each([
    ['40.80, -91.26', { lat: 40.8, lon: -91.26 }],
    ['40.80 -91.26', { lat: 40.8, lon: -91.26 }],
    ['  35;-97.5 ', { lat: 35, lon: -97.5 }],
    ['40.8N 91.26W', { lat: 40.8, lon: -91.26 }],
    ['29.95° N, 90.07° W', { lat: 29.95, lon: -90.07 }],
  ])('parses %s', (text, expected) => {
    expect(parseLatLon(text)).toEqual(expected);
  });
  it.each(['Chicago', '91, 10', '40.8, -191', '', '40.8'])('rejects %s', (text) => {
    expect(parseLatLon(text)).toBeNull();
  });
});

describe('Open-Meteo request + parsing', () => {
  it('builds the 77-point CONUS URL with every hourly variable', () => {
    const { lats, lons } = conusAxes();
    expect(lats).toHaveLength(7);
    expect(lons).toHaveLength(11);
    expect(lats[0]).toBe(24);
    expect(lats[6]).toBe(50);
    expect(lons[0]).toBe(-125);
    expect(lons[10]).toBe(-66);
    const url = new URL(buildGfsUrl(lats, lons));
    expect(url.origin + url.pathname).toBe('https://api.open-meteo.com/v1/gfs');
    expect(url.searchParams.get('latitude')!.split(',')).toHaveLength(77);
    expect(url.searchParams.get('longitude')!.split(',')).toHaveLength(77);
    expect(url.searchParams.get('hourly')!.split(',')).toEqual([...GFS_HOURLY]);
    expect(url.searchParams.get('past_hours')).toBe('2');
    expect(url.searchParams.get('forecast_hours')).toBe('24');
    expect(url.searchParams.get('wind_speed_unit')).toBe('mph');
  });

  it('chunks CONUS grid points in row-major order and supports wind-only plume URLs', () => {
    const { lats, lons } = conusAxes();
    const chunks = chunkGridPoints(lats, lons, 11);
    expect(chunks).toHaveLength(7);
    expect(chunks.every((c) => c.length === 11)).toBe(true);
    expect(chunks.flat()).toEqual(gridPoints(lats, lons));
    const url = new URL(buildGfsUrl([40.83], [-91.28], { pastHours: 72, forecastHours: 240, hourly: PLUME_GFS_HOURLY }));
    expect(url.searchParams.get('hourly')!.split(',')).toEqual([...PLUME_GFS_HOURLY]);
  });

  it('parses a multi-point array response into u/v grids', () => {
    const lats = [30, 31];
    const lons = [-100, -99];
    const pts = gridPoints(lats, lons);
    const loc = (k: number) => ({
      latitude: pts[k].lat,
      longitude: pts[k].lon,
      utc_offset_seconds: 0,
      hourly: {
        time: ['2026-11-22T18:00', '2026-11-22T19:00'],
        wind_speed_10m: [10, 20],
        wind_direction_10m: [270, 180],
        wind_gusts_10m: [15, null],
        wind_speed_80m: [12, 12],
        wind_direction_80m: [0, 0],
        wind_speed_850hPa: [30 + k, 30],
        wind_direction_850hPa: [225, 225],
        wind_speed_500hPa: [50, 50],
        wind_direction_500hPa: [270, 270],
        wind_speed_250hPa: [120, 120],
        wind_direction_250hPa: [260, 260],
        pressure_msl: [1000 + k, 1001],
        precipitation: [0, 1.2],
        cape: [250, null],
      },
    });
    const g = parseGfsResponse([0, 1, 2, 3].map(loc), lats, lons);
    expect(g.nx).toBe(2);
    expect(g.ny).toBe(2);
    expect(g.times).toEqual([Date.UTC(2026, 10, 22, 18), Date.UTC(2026, 10, 22, 19)]);
    expect(g.wind['10m'].u[0][0]).toBeCloseTo(10); // from west → +u
    expect(g.wind['10m'].v[1][0]).toBeCloseTo(20); // from south → +v
    expect(g.wind['80m'].v[0][0]).toBeCloseTo(-12);
    expect(g.wind['850'].u[0][3]).toBeCloseTo(33 / Math.SQRT2, 4);
    expect(g.pressure[0][2]).toBe(1002);
    expect(g.gust[1][0]).toBeNaN();
    expect(g.cape[1][0]).toBeNaN();
  });

  it('accepts a single-object response and rejects errors / mismatches', () => {
    const one = {
      utc_offset_seconds: 0,
      hourly: { time: ['2026-11-22T18:00'], wind_speed_10m: [5], wind_direction_10m: [90] },
    };
    expect(parseGfsResponse(one, [30], [-100]).wind['10m'].u[0][0]).toBeCloseTo(-5);
    expect(() => parseGfsResponse({ error: true, reason: 'bad' }, [30], [-100])).toThrow(/bad/);
    expect(() => parseGfsResponse([one], [30, 31], [-100])).toThrow(/expected 2/);
  });
});

describe('plume material url state', () => {
  it('serialises pm only when the material is not lead and round-trips it', () => {
    const base = parseUrlState('');
    expect(serializeUrlState({ ...base, plumeMaterial: 'pb' })).not.toContain('pm=');
    const q = serializeUrlState({ ...base, plume: true, plumeMaterial: 'du' });
    expect(q).toContain('pm=du');
    expect(parseUrlState(`?${q}`).plumeMaterial).toBe('du');
    expect(parseUrlState('?pm=plutonium').plumeMaterial).toBeUndefined();
  });
});
