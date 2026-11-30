import { describe, expect, it } from 'vitest';
import {
  alertsToCells,
  classifyAlert,
  geometryCentroid,
  isIowaAlert,
  mergeZoneGeometries,
  parseEventMotion,
  type NwsFeature,
} from './nws';

describe('parseEventMotion', () => {
  it('parses a single radar-tracked cell', () => {
    const m = parseEventMotion('2026-05-16T21:52:00-00:00...storm...245DEG...35KT...41.23,-91.45')!;
    expect(m).not.toBeNull();
    expect(m.fromDeg).toBe(245);
    expect(m.towardDeg).toBe(65);
    expect(m.speedKt).toBe(35);
    expect(m.speedMph).toBeCloseTo(40.28, 1);
    expect(m.kind).toBe('storm');
    expect(m.points).toEqual([{ lat: 41.23, lon: -91.45 }]);
    expect(m.timeMs).toBe(Date.UTC(2026, 4, 16, 21, 52));
    // Moving toward ENE → positive u and v.
    expect(m.u).toBeGreaterThan(0);
    expect(m.v).toBeGreaterThan(0);
    expect(Math.hypot(m.u, m.v)).toBeCloseTo(35 * 0.514444, 3);
  });
  it('parses a squall line with several points and the API array form', () => {
    const m = parseEventMotion(['2026-04-04T22:48:00-00:00...storms...236DEG...38KT...41.53,-89.88 41.21,-90.12 40.9,-90.4'])!;
    expect(m.kind).toBe('storms');
    expect(m.points).toHaveLength(3);
    expect(m.points[2]).toEqual({ lat: 40.9, lon: -90.4 });
  });
  it('tolerates spacing / KTS variants and missing time', () => {
    const m = parseEventMotion('...storm... 270 DEG ... 20 KTS ... 35.1,-97.2')!;
    expect(m.fromDeg).toBe(270);
    expect(m.speedKt).toBe(20);
    expect(m.time).toBeNull();
    expect(m.u).toBeCloseTo(20 * 0.514444, 3);
  });
  it('rejects junk', () => {
    expect(parseEventMotion('')).toBeNull();
    expect(parseEventMotion(undefined)).toBeNull();
    expect(parseEventMotion('no motion here')).toBeNull();
    expect(parseEventMotion('...storm...999DEG...10KT...')).toBeNull();
  });
  it('preserves positive Eastern-Hemisphere longitudes (Guam) while flipping unsigned CONUS longitudes', () => {
    const guam = parseEventMotion('2026-08-10T06:00:00-00:00...storm...090DEG...25KT...13.48,144.79')!;
    expect(guam.points[0]).toEqual({ lat: 13.48, lon: 144.79 });
    const conusUnsigned = parseEventMotion('2026-08-10T06:00:00-00:00...storm...250DEG...30KT...41.20,91.50')!;
    expect(conusUnsigned.points[0]).toEqual({ lat: 41.2, lon: -91.5 });
  });
});

describe('classifyAlert', () => {
  it('ranks tornado warnings highest and marks trackable types', () => {
    const tor = classifyAlert('Tornado Warning');
    expect(tor.category).toBe('tornado');
    expect(tor.trackable).toBe(true);
    expect(tor.priority).toBeGreaterThan(classifyAlert('Severe Thunderstorm Warning').priority);
    expect(classifyAlert('Tornado Watch').trackable).toBe(false);
    expect(classifyAlert('Hurricane Warning').category).toBe('hurricane');
    expect(classifyAlert('Tropical Storm Warning').category).toBe('tropical');
    expect(classifyAlert('Flash Flood Warning').category).toBe('flood');
    expect(classifyAlert('High Wind Warning').category).toBe('wind');
    expect(classifyAlert('Special Marine Warning').category).toBe('marine');
    expect(classifyAlert('Special Marine Warning').trackable).toBe(true);
    expect(classifyAlert('Gale Warning')).toMatchObject({ category: 'marine', trackable: false });
    expect(classifyAlert('Hurricane Force Wind Warning').category).toBe('marine');
    expect(classifyAlert('Storm Warning').category).toBe('marine');
    expect(classifyAlert('Winter Storm Warning').category).toBe('winter');
    expect(classifyAlert('Special Weather Statement').category).toBe('statement');
    expect(classifyAlert('Frost Advisory').category).toBe('other');
  });

  it('classifies air quality, pollution, smoke, and hazmat alerts as trackable air hazards', () => {
    expect(classifyAlert('Air Quality Alert')).toMatchObject({ category: 'air', trackable: true, priority: 66 });
    expect(classifyAlert('Dense Smoke Advisory')).toMatchObject({ category: 'air', trackable: true, priority: 66 });
    expect(classifyAlert('Hazardous Materials Warning')).toMatchObject({ category: 'air', trackable: true, priority: 90 });
    expect(classifyAlert('Shelter In Place Warning')).toMatchObject({ category: 'air', trackable: true, priority: 90 });
    expect(classifyAlert('Civil Emergency Message')).toMatchObject({ category: 'air', trackable: true, priority: 90 });
  });
});

describe('mergeZoneGeometries and isIowaAlert', () => {
  it('merges zone polygons and multipolygons cleanly', () => {
    const p1 = { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]] };
    const p2 = { type: 'Polygon', coordinates: [[[2, 0], [3, 0], [3, 1], [2, 1], [2, 0]]] };
    expect(mergeZoneGeometries([null, undefined])).toBeNull();
    expect(mergeZoneGeometries([p1])).toEqual(p1);
    const merged = mergeZoneGeometries([p1, p2]);
    expect(merged?.type).toBe('MultiPolygon');
    expect((merged as { coordinates: unknown[] }).coordinates).toHaveLength(2);
  });

  it('detects Iowa alerts from affectedZones or areaDesc', () => {
    expect(
      isIowaAlert({
        geometry: null,
        properties: { event: 'Air Quality Alert', affectedZones: ['https://api.weather.gov/zones/county/IAC057'] },
      }),
    ).toBe(true);
    expect(
      isIowaAlert({
        geometry: null,
        properties: { event: 'Air Quality Alert', areaDesc: 'Des Moines, IA; Lee, IA' },
      }),
    ).toBe(true);
    expect(
      isIowaAlert({
        geometry: null,
        properties: { event: 'Air Quality Alert', areaDesc: 'Fairbanks Metro Area', affectedZones: ['https://api.weather.gov/zones/forecast/AKZ844'] },
      }),
    ).toBe(false);
  });
});

describe('geometryCentroid', () => {
  it('finds the centre of a square and an area-weighted multipolygon', () => {
    const sq = { type: 'Polygon', coordinates: [[[-92, 40], [-90, 40], [-90, 42], [-92, 42], [-92, 40]]] };
    expect(geometryCentroid(sq)).toEqual({ lat: 41, lon: -91 });
    const multi = {
      type: 'MultiPolygon',
      coordinates: [
        [[[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]]], // area 4, centre (1,1)
        [[[10, 0], [11, 0], [11, 1], [10, 1], [10, 0]]], // area 1, centre (10.5, .5)
      ],
    };
    const c = geometryCentroid(multi)!;
    expect(c.lon).toBeCloseTo((4 * 1 + 1 * 10.5) / 5);
    expect(c.lat).toBeCloseTo((4 * 1 + 1 * 0.5) / 5);
    expect(geometryCentroid(null)).toBeNull();
    expect(geometryCentroid({ type: 'Point', coordinates: [1, 2] })).toBeNull();
  });
});

describe('alertsToCells', () => {
  const poly = (lon: number, lat: number) => ({
    type: 'Polygon',
    coordinates: [[[lon - 0.2, lat - 0.2], [lon + 0.2, lat - 0.2], [lon + 0.2, lat + 0.2], [lon - 0.2, lat + 0.2], [lon - 0.2, lat - 0.2]]],
  });
  const features: NwsFeature[] = [
    { geometry: poly(-97, 35), properties: { id: 'svr', event: 'Severe Thunderstorm Warning', severity: 'Severe' } },
    {
      geometry: poly(-91, 41),
      properties: {
        id: 'tor',
        event: 'Tornado Warning',
        severity: 'Extreme',
        parameters: { eventMotionDescription: ['2026-05-16T21:52:00-00:00...storm...245DEG...35KT...41.23,-91.45'] },
      },
    },
    { geometry: poly(-80, 30), properties: { id: 'frost', event: 'Frost Advisory' } },
    { geometry: null, properties: { id: 'nogeo', event: 'Tornado Warning' } },
  ];
  it('keeps trackable alerts, prefers the radar fix, sorts by priority', () => {
    const cells = alertsToCells(features);
    expect(cells.map((c) => c.id)).toEqual(['tor', 'svr']);
    expect(cells[0].radarFix).toBe(true);
    expect(cells[0].lat).toBe(41.23);
    expect(cells[0].motion?.towardDeg).toBe(65);
    expect(cells[1].radarFix).toBe(false);
    expect(cells[1].lat).toBeCloseTo(35);
  });
});
