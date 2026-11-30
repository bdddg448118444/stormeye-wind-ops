import { describe, expect, it } from 'vitest';
import {
  buildEnsembleGeoJson,
  buildEnsembleUrl,
  computeEnsembleTrack,
  ECMWF_ENDPOINT,
  ECMWF_HOURLY,
  ENSEMBLE_GRID,
  ENSEMBLE_MODELS,
  ENSEMBLE_STYLE,
  ensembleAxes,
  ensembleConfidence,
  GEM_ENDPOINT,
  GEM_HOURLY,
  parseEnsembleResponse,
  summarizeEnsembleAt,
  windAtAltitude,
  type EnsembleMember,
  type EnsembleTrackOptions,
} from './ensemble';
import { distanceM, type LatLon } from './geo';
import { BlendedSampler, samplePoint, type LevelKey } from './grid';
import { gridPoints, PLUME_GRID } from './openMeteo';
import { MS_TO_MPH } from './wind';
import { HOUR, makeGrid } from '../test/fixtures';

const T0 = Date.UTC(2026, 10, 25, 15);
const SRC: LatLon = { lat: 40.83, lon: -91.28 };

type Vec = { u: number; v: number };
const uniform =
  (levels: Partial<Record<LevelKey, Vec>>): EnsembleTrackOptions['wind'] =>
  (level) =>
    levels[level] ?? null;

describe('ENSEMBLE_GRID', () => {
  it('is a 77-node cube over the 20-54N / 126-54W CONUS+Atlantic box', () => {
    const { lats, lons } = ensembleAxes();
    expect(lats.length * lons.length).toBe(77);
    expect(ENSEMBLE_GRID.nx * ENSEMBLE_GRID.ny).toBe(77);
    expect(lats[0]).toBe(20);
    expect(lats[lats.length - 1]).toBe(54);
    expect(lons[0]).toBe(-126);
    expect(lons[lons.length - 1]).toBe(-54);
    // Fits inside the GFS plume box with ~2x sharper spacing than a 40-node box.
    expect(ENSEMBLE_GRID.south).toBeGreaterThanOrEqual(PLUME_GRID.south);
    expect(ENSEMBLE_GRID.north).toBeLessThanOrEqual(PLUME_GRID.north);
    expect(ENSEMBLE_GRID.west).toBeGreaterThanOrEqual(PLUME_GRID.west);
    expect(ENSEMBLE_GRID.east).toBeLessThanOrEqual(PLUME_GRID.east);
  });

  it('lists the three models with distinct styles', () => {
    expect(ENSEMBLE_MODELS).toEqual(['gfs', 'ecmwf', 'gem']);
    expect(ENSEMBLE_STYLE.gfs).toEqual({ color: '#f472b6', label: 'NOAA GFS' });
    expect(ENSEMBLE_STYLE.ecmwf).toEqual({ color: '#f59e0b', label: 'ECMWF IFS' });
    expect(ENSEMBLE_STYLE.gem).toEqual({ color: '#38bdf8', label: 'CMC GEM' });
  });
});

describe('buildEnsembleUrl', () => {
  const { lats, lons } = ensembleAxes();
  const pts = gridPoints(lats, lons);

  it('builds the ECMWF URL with 8 variables and a 168p+168f window', () => {
    const url = new URL(buildEnsembleUrl('ecmwf', pts));
    expect(`${url.origin}${url.pathname}`).toBe(ECMWF_ENDPOINT);
    const hourly = url.searchParams.get('hourly')!.split(',');
    expect(hourly).toEqual([...ECMWF_HOURLY]);
    expect(hourly.length).toBeLessThanOrEqual(10);
    expect(hourly).toContain('wind_speed_100m');
    expect(hourly).not.toContain('wind_speed_80m');
    expect(url.searchParams.get('past_hours')).toBe('168');
    expect(url.searchParams.get('forecast_hours')).toBe('168');
    expect(url.searchParams.get('wind_speed_unit')).toBe('mph');
    expect(url.searchParams.get('latitude')!.split(',')).toHaveLength(77);
    expect(url.searchParams.get('longitude')!.split(',')).toHaveLength(77);
  });

  it('builds the GEM URL with 80m wind and honours custom windows', () => {
    const url = new URL(buildEnsembleUrl('gem', pts.slice(0, 3), { pastHours: 24, forecastHours: 72 }));
    expect(`${url.origin}${url.pathname}`).toBe(GEM_ENDPOINT);
    const hourly = url.searchParams.get('hourly')!.split(',');
    expect(hourly).toEqual([...GEM_HOURLY]);
    expect(hourly.length).toBeLessThanOrEqual(10);
    expect(hourly).toContain('wind_speed_80m');
    expect(url.searchParams.get('past_hours')).toBe('24');
    expect(url.searchParams.get('forecast_hours')).toBe('72');
    expect(url.searchParams.get('latitude')).toBe('20,20,20');
    expect(url.searchParams.get('longitude')).toBe(`${pts[0].lon},${pts[1].lon},${pts[2].lon}`);
  });
});

describe('parseEnsembleResponse', () => {
  const lats = [30, 40];
  const lons = [-100, -90];
  const times = ['2026-11-25T15:00', '2026-11-25T16:00'];

  function fakeLocations(vars: readonly string[], value: (name: string, k: number) => number) {
    return gridPoints(lats, lons).map((_, k) => ({
      utc_offset_seconds: 0,
      hourly: {
        time: times,
        ...Object.fromEntries(vars.map((v) => [v, times.map(() => value(v, k))])),
      },
    }));
  }

  // Speed in mph by level; direction 270 (from the west) => u = +speed, v = 0.
  const speedFor = (name: string, k: number): number => {
    if (name.startsWith('wind_direction')) return 270;
    if (name.endsWith('10m')) return 5 + k;
    if (name.endsWith('80m') || name.endsWith('100m')) return 10 + k;
    if (name.endsWith('850hPa')) return 20 + k;
    return 40 + k;
  };

  it('maps ECMWF 100m wind into the 80m slot and leaves 250 hPa NaN', () => {
    const g = parseEnsembleResponse('ecmwf', fakeLocations(ECMWF_HOURLY, speedFor), lats, lons);
    expect(g.nx).toBe(2);
    expect(g.ny).toBe(2);
    expect(g.times).toEqual([Date.UTC(2026, 10, 25, 15), Date.UTC(2026, 10, 25, 16)]);
    for (let k = 0; k < 4; k++) {
      expect(g.wind['10m'].u[0][k]).toBeCloseTo(5 + k, 4);
      expect(g.wind['80m'].u[1][k]).toBeCloseTo(10 + k, 4);
      expect(g.wind['80m'].v[1][k]).toBeCloseTo(0, 4);
      expect(g.wind['850'].u[0][k]).toBeCloseTo(20 + k, 4);
      expect(g.wind['500'].u[0][k]).toBeCloseTo(40 + k, 4);
      expect(Number.isNaN(g.wind['250'].u[0][k])).toBe(true);
      expect(Number.isNaN(g.gust[0][k])).toBe(true);
    }
    // No 250 hPa data => samplePoint at that level is null, the rest sample fine.
    expect(samplePoint(g, 35, -95, Date.UTC(2026, 10, 25, 15), '250')).toBeNull();
    expect(samplePoint(g, 30, -100, Date.UTC(2026, 10, 25, 15), '80m')!.u).toBeCloseTo(10, 4);
  });

  it('does not mutate the ECMWF input and accepts a single object', () => {
    const one = fakeLocations(ECMWF_HOURLY, speedFor).slice(0, 1)[0];
    const g = parseEnsembleResponse('ecmwf', one, [30], [-100]);
    expect(g.wind['80m'].u[0][0]).toBeCloseTo(10, 4);
    expect('wind_speed_80m' in one.hourly).toBe(false);
  });

  it('parses GEM 80m wind directly', () => {
    const g = parseEnsembleResponse('gem', fakeLocations(GEM_HOURLY, speedFor), lats, lons);
    for (let k = 0; k < 4; k++) {
      expect(g.wind['80m'].u[0][k]).toBeCloseTo(10 + k, 4);
      expect(g.wind['850'].u[1][k]).toBeCloseTo(20 + k, 4);
      expect(Number.isNaN(g.wind['250'].v[0][k])).toBe(true);
    }
  });

  it('rejects error payloads and point-count mismatches', () => {
    expect(() => parseEnsembleResponse('gem', { error: true, reason: 'quota' }, lats, lons)).toThrow(/quota/);
    expect(() => parseEnsembleResponse('ecmwf', { error: true, reason: 'quota' }, lats, lons)).toThrow(/quota/);
    expect(() => parseEnsembleResponse('gem', fakeLocations(GEM_HOURLY, speedFor).slice(0, 3), lats, lons)).toThrow(
      /expected 4/,
    );
  });
});

describe('windAtAltitude', () => {
  const w = uniform({ '10m': { u: 0, v: 10 }, '80m': { u: 0, v: 20 }, '850': { u: 10, v: 0 }, '500': { u: 30, v: 0 } });

  it('blends 10m <-> 80m <-> 850 <-> 500 like dispersion.ts', () => {
    expect(windAtAltitude(w, 10, 0, 0, 0)).toEqual({ u: 0, v: 10 });
    expect(windAtAltitude(w, 45, 0, 0, 0)).toEqual({ u: 0, v: 15 });
    expect(windAtAltitude(w, 80, 0, 0, 0)).toEqual({ u: 0, v: 20 });
    const mid = windAtAltitude(w, 790, 0, 0, 0)!;
    expect(mid.u).toBeCloseTo(5);
    expect(mid.v).toBeCloseTo(10);
    expect(windAtAltitude(w, 1500, 0, 0, 0)).toEqual({ u: 10, v: 0 });
    expect(windAtAltitude(w, 3500, 0, 0, 0)!.u).toBeCloseTo(20);
  });

  it('holds 500 hPa above 5.5 km when 250 hPa is missing (ECMWF / GEM)', () => {
    expect(windAtAltitude(w, 8000, 0, 0, 0)).toEqual({ u: 30, v: 0 });
  });
});

describe('computeEnsembleTrack', () => {
  const shear = uniform({ '10m': { u: 0, v: 5 }, '80m': { u: 0, v: 5 }, '850': { u: 10, v: 0 }, '500': { u: 20, v: 0 } });

  it('emits hourly points from hour 0 with RK2 accuracy in uniform flow', () => {
    const track = computeEnsembleTrack({
      source: SRC,
      startMs: T0,
      maxHours: 24,
      wind: shear,
      altitudeAtHour: () => 1500,
    });
    expect(track).toHaveLength(25);
    expect(track[0]).toMatchObject({ lat: SRC.lat, lon: SRC.lon, t: T0, leadH: 0 });
    expect(track[24].leadH).toBe(24);
    expect(track[24].t).toBe(T0 + 24 * HOUR);
    // 10 m/s due east for 24 h = 864 km.
    expect(distanceM(SRC, track[24]) / 1000).toBeCloseTo(864, 0);
    expect(track[24].lon).toBeGreaterThan(SRC.lon);
    expect(track[12].headingDeg).toBeCloseTo(90, 3);
    expect(track.every((p) => !p.extrapolated)).toBe(true);
  });

  it('flies at the requested altitude, so vertical shear changes the track', () => {
    const low = computeEnsembleTrack({ source: SRC, startMs: T0, maxHours: 12, wind: shear, altitudeAtHour: () => 50 });
    const high = computeEnsembleTrack({ source: SRC, startMs: T0, maxHours: 12, wind: shear, altitudeAtHour: () => 3500 });
    // Low: 5 m/s north => 216 km north. High: 15 m/s east => 648 km east.
    expect(low[12].lat).toBeGreaterThan(SRC.lat + 1.8);
    expect(low[12].lon).toBeCloseTo(SRC.lon, 3);
    expect(distanceM(SRC, low[12]) / 1000).toBeCloseTo(216, 0);
    expect(high[12].lat).toBeLessThan(SRC.lat + 0.1);
    expect(distanceM(SRC, high[12]) / 1000).toBeCloseTo(648, 0);
  });

  it('follows a time-varying altitude profile (rise from surface to 850 hPa)', () => {
    const track = computeEnsembleTrack({
      source: SRC,
      startMs: T0,
      maxHours: 12,
      wind: shear,
      altitudeAtHour: (h) => (h < 6 ? 10 : 1500),
    });
    // First 6 h north (108 km), next 6 h east (216 km).
    const at6 = track[6];
    expect(distanceM(SRC, at6) / 1000).toBeCloseTo(108, 0);
    expect(at6.lon).toBeCloseTo(SRC.lon, 3);
    expect(distanceM(at6, track[12]) / 1000).toBeCloseTo(216, 0);
    expect(track[12].headingDeg).toBeCloseTo(90, 0);
  });

  it('matches the GFS particle altitude through a real BlendedSampler grid', () => {
    const lats = [14, 25.5, 37, 48.5, 60];
    const lons = [-134, -122, -110, -98, -86, -74, -62, -50];
    const times = Array.from({ length: 49 }, (_, i) => T0 + i * HOUR);
    const mph = 10 * MS_TO_MPH;
    const g = makeGrid(lats, lons, times, {
      wind: (level) => (level === '850' ? { u: mph, v: 0 } : level === '500' ? { u: 2 * mph, v: 0 } : { u: 0, v: 0 }),
    });
    const sampler = new BlendedSampler(g);
    const track = computeEnsembleTrack({
      source: SRC,
      startMs: T0,
      maxHours: 24,
      wind: (level, lat, lon, t) => sampler.uvMs(lat, lon, t, level),
      altitudeAtHour: () => 3500, // halfway 850 -> 500 => 15 m/s
    });
    expect(distanceM(SRC, track[24]) / 1000).toBeCloseTo(1296, -1);
  });

  it('holds the last wind off-grid and flags extrapolated', () => {
    // Data only west of 90W; the track starts at 91.28W and drifts east off it.
    const wind: EnsembleTrackOptions['wind'] = (_level, _lat, lon) => (lon <= -90 ? { u: 10, v: 0 } : null);
    const track = computeEnsembleTrack({ source: SRC, startMs: T0, maxHours: 12, wind, altitudeAtHour: () => 1500 });
    expect(track[1].extrapolated).toBe(false);
    const firstOff = track.findIndex((p) => p.extrapolated);
    expect(firstOff).toBeGreaterThan(0);
    expect(track.slice(firstOff + 1).every((p) => p.extrapolated)).toBe(true);
    // Persistence keeps it moving east at the same 10 m/s.
    expect(distanceM(SRC, track[12]) / 1000).toBeCloseTo(432, 0);
  });

  it('flags hours past windEndMs as extrapolated on the held wind', () => {
    const track = computeEnsembleTrack({
      source: SRC,
      startMs: T0,
      maxHours: 10,
      wind: shear,
      altitudeAtHour: () => 1500,
      windEndMs: T0 + 5 * HOUR,
    });
    expect(track.slice(0, 6).every((p) => !p.extrapolated)).toBe(true);
    expect(track.slice(6).every((p) => p.extrapolated)).toBe(true);
    expect(distanceM(SRC, track[10]) / 1000).toBeCloseTo(360, 0);
  });
});

function memberFor(model: EnsembleMember['model'], wind: Vec, altitude = 1500, hours = 168): EnsembleMember {
  return {
    model,
    track: computeEnsembleTrack({
      source: SRC,
      startMs: T0,
      maxHours: hours,
      wind: uniform({ '10m': wind, '80m': wind, '850': wind, '500': wind }),
      altitudeAtHour: () => altitude,
    }),
  };
}

describe('summarizeEnsembleAt', () => {
  it('rates agreeing models as high confidence', () => {
    const members = [
      memberFor('gfs', { u: 8, v: 1 }),
      memberFor('ecmwf', { u: 8.2, v: 1.1 }),
      memberFor('gem', { u: 7.9, v: 0.9 }),
    ];
    const s = summarizeEnsembleAt(members, 48)!;
    expect(s.hour).toBe(48);
    expect(s.t).toBe(T0 + 48 * HOUR);
    expect(s.positions.map((p) => p.model)).toEqual(['gfs', 'ecmwf', 'gem']);
    expect(s.maxSpreadKm).toBeLessThan(80);
    expect(s.meanSpreadKm).toBeLessThan(s.maxSpreadKm);
    expect(s.driftKm).toBeGreaterThan(1300);
    expect(s.confidence).toBe('high');
  });

  it('rates diverging models as low confidence', () => {
    const members = [
      memberFor('gfs', { u: 8, v: 0 }),
      memberFor('ecmwf', { u: 0, v: 8 }),
      memberFor('gem', { u: -4, v: -4 }),
    ];
    const s = summarizeEnsembleAt(members, 24)!;
    expect(s.maxSpreadKm).toBeGreaterThan(500);
    expect(s.confidence).toBe('low');
  });

  it('computes max pairwise and mean centroid spread correctly', () => {
    const a = memberFor('gfs', { u: 0, v: 0 });
    const b = memberFor('ecmwf', { u: 5, v: 0 });
    const s = summarizeEnsembleAt([a, b], 10)!;
    // b moved 180 km east; centroid sits halfway.
    expect(s.maxSpreadKm).toBeCloseTo(180, 0);
    expect(s.meanSpreadKm).toBeCloseTo(90, 0);
    expect(s.driftKm).toBeCloseTo(90, 0);
    expect(s.confidence).toBe('moderate');
  });

  it('interpolates fractional hours and returns null with fewer than two members', () => {
    const a = memberFor('gfs', { u: 10, v: 0 }, 1500, 4);
    const b = memberFor('gem', { u: 10, v: 0 }, 1500, 4);
    expect(summarizeEnsembleAt([a], 2)).toBeNull();
    expect(summarizeEnsembleAt([a, { model: 'ecmwf', track: [] }], 2)).toBeNull();
    const s = summarizeEnsembleAt([a, b], 2.5)!;
    expect(s.maxSpreadKm).toBeCloseTo(0, 6);
    expect(s.driftKm).toBeCloseTo(90, 0);
  });
});

describe('ensembleConfidence', () => {
  it('scales the thresholds with drift distance', () => {
    expect(ensembleConfidence(80, 100)).toBe('high');
    expect(ensembleConfidence(81, 100)).toBe('moderate');
    expect(ensembleConfidence(200, 100)).toBe('moderate');
    expect(ensembleConfidence(201, 100)).toBe('low');
    // 2,000 km of drift: 500 km is still high, 1,100 km moderate.
    expect(ensembleConfidence(500, 2000)).toBe('high');
    expect(ensembleConfidence(1100, 2000)).toBe('moderate');
    expect(ensembleConfidence(1101, 2000)).toBe('low');
  });
});

describe('buildEnsembleGeoJson', () => {
  const members = [memberFor('gfs', { u: 5, v: 0 }), memberFor('ecmwf', { u: 5, v: 1 }), memberFor('gem', { u: 4, v: -1 })];

  it('emits tracks and D1/D2/D3/D5/D7 waypoints for ECMWF and GEM only', () => {
    const fc = buildEnsembleGeoJson(members);
    expect(fc.type).toBe('FeatureCollection');
    const tracks = fc.features.filter((f) => f.properties?.kind === 'ensemble-track');
    const wps = fc.features.filter((f) => f.properties?.kind === 'ensemble-wp');
    expect(tracks.map((f) => f.properties?.model)).toEqual(['ecmwf', 'gem']);
    expect(fc.features.some((f) => f.properties?.model === 'gfs')).toBe(false);
    expect(tracks[0].properties).toMatchObject({ label: 'ECMWF IFS', color: '#f59e0b' });
    expect(tracks[1].properties).toMatchObject({ label: 'CMC GEM', color: '#38bdf8' });
    expect(tracks[0].geometry.type).toBe('LineString');
    expect((tracks[0].geometry as GeoJSON.LineString).coordinates).toHaveLength(169);
    expect(wps).toHaveLength(10);
    expect(wps.filter((f) => f.properties?.model === 'ecmwf').map((f) => f.properties?.day)).toEqual([
      'D1',
      'D2',
      'D3',
      'D5',
      'D7',
    ]);
    const d3 = wps.find((f) => f.properties?.model === 'gem' && f.properties?.hour === 72)!;
    const p72 = members[2].track[72];
    expect((d3.geometry as GeoJSON.Point).coordinates).toEqual([p72.lon, p72.lat]);
    expect(d3.properties).toMatchObject({ color: '#38bdf8', label: 'CMC GEM' });
  });

  it('splits each track into past and forecast segments at splitAtMs', () => {
    const split = T0 + 30.5 * HOUR;
    const fc = buildEnsembleGeoJson(members, split);
    const ecmwf = fc.features.filter((f) => f.properties?.kind === 'ensemble-track' && f.properties?.model === 'ecmwf');
    expect(ecmwf.map((f) => f.properties?.segment)).toEqual(['past', 'forecast']);
    const past = (ecmwf[0].geometry as GeoJSON.LineString).coordinates;
    const fwd = (ecmwf[1].geometry as GeoJSON.LineString).coordinates;
    expect(past).toHaveLength(32); // hours 0..30 + split point
    expect(past[past.length - 1]).toEqual(fwd[0]);
    expect(fwd).toHaveLength(1 + 168 - 30);
  });

  it('returns an empty collection with no plottable members', () => {
    expect(buildEnsembleGeoJson([members[0]]).features).toEqual([]);
    expect(buildEnsembleGeoJson([{ model: 'gem', track: [] }]).features).toEqual([]);
  });
});
