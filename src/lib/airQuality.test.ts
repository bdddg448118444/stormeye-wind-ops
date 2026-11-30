import { describe, expect, it } from 'vitest';
import {
  AQ_STALE_MS,
  buildAqGeoJson,
  median,
  parseAirFireGeoJson,
  parseAirFireTime,
  parsePm25,
  pm25ToAqi,
  slimAirFireGeoJson,
  summarizeDownwindAq,
  type AqStation,
} from './airQuality';
import { destination } from './geo';
import { parseUrlState, serializeUrlState, DEFAULT_URL_STATE } from './urlState';

const NOW = Date.UTC(2026, 10, 26, 3, 0, 0);

function feature(props: Record<string, unknown>, lon = -91.28, lat = 40.83) {
  return { type: 'Feature', geometry: { type: 'Point', coordinates: [lon, lat] }, properties: props };
}

// Shapes copied from the live AirFire exports.
const AIRNOW_FIXTURE = {
  type: 'FeatureCollection',
  features: [
    feature(
      {
        monitorID: '0001770edc620bb8_124000052001',
        AQSID: '000052001',
        deviceType: 'Monitor',
        siteName: 'Charette',
        timezone: 'America/Toronto',
        dataSource: 'AirNow',
        lastValidUTCTime: '2026-11-26 02:00:00',
        'PM2.5_nowcast': ' 12.6',
        'PM2.5_1hr': ' 14.3',
      },
      -72.8928,
      46.4425,
    ),
    feature({
      monitorID: 'nowcast-only',
      siteName: 'Nowcast Only',
      dataSource: 'AirNow',
      lastValidUTCTime: '2026-11-26 01:00:00',
      'PM2.5_nowcast': '  3.2',
      'PM2.5_1hr': 'NA',
    }),
    feature({ monitorID: 'stale', siteName: 'Stale', lastValidUTCTime: '2026-11-25 18:00:00', 'PM2.5_1hr': '5' }),
    feature({ monitorID: 'na', siteName: 'No data', lastValidUTCTime: '2026-11-26 02:00:00', 'PM2.5_1hr': 'NA', 'PM2.5_nowcast': null }),
    feature({ monitorID: 'neg', siteName: 'Negative', lastValidUTCTime: '2026-11-26 02:00:00', 'PM2.5_1hr': '-2.0' }),
    feature({ monitorID: 'absurd', siteName: 'Absurd', lastValidUTCTime: '2026-11-26 02:00:00', 'PM2.5_1hr': '9999' }),
    { type: 'Feature', geometry: null, properties: { monitorID: 'nogeo', 'PM2.5_1hr': '4' } },
  ],
};

function station(id: string, at: { lat: number; lon: number }, pm25: number, network: AqStation['network'] = 'airnow'): AqStation {
  return {
    id,
    name: id,
    network,
    deviceType: null,
    lat: at.lat,
    lon: at.lon,
    pm25,
    pm25_1hr: pm25,
    pm25Nowcast: null,
    updatedMs: NOW,
    ...pm25ToAqi(pm25),
  };
}

describe('2024 EPA PM2.5 AQI', () => {
  it('hits every breakpoint edge', () => {
    expect(pm25ToAqi(0)).toEqual({ aqi: 0, category: 'Good', color: '#22c55e' });
    expect(pm25ToAqi(9.0).aqi).toBe(50);
    expect(pm25ToAqi(9.1)).toMatchObject({ aqi: 51, category: 'Moderate', color: '#eab308' });
    expect(pm25ToAqi(35.4).aqi).toBe(100);
    expect(pm25ToAqi(35.5)).toMatchObject({ aqi: 101, category: 'USG', color: '#f97316' });
    expect(pm25ToAqi(55.4).aqi).toBe(150);
    expect(pm25ToAqi(55.5)).toMatchObject({ aqi: 151, category: 'Unhealthy', color: '#ef4444' });
    expect(pm25ToAqi(125.4).aqi).toBe(200);
    expect(pm25ToAqi(125.5)).toMatchObject({ aqi: 201, category: 'Very Unhealthy', color: '#a855f7' });
    expect(pm25ToAqi(225.4).aqi).toBe(300);
    expect(pm25ToAqi(225.5)).toMatchObject({ aqi: 301, category: 'Hazardous', color: '#991b1b' });
    expect(pm25ToAqi(325.4).aqi).toBe(500);
    expect(pm25ToAqi(900)).toMatchObject({ aqi: 500, category: 'Hazardous' });
  });

  it('truncates to 0.1 µg/m³ and interpolates inside a band', () => {
    // 9.05 truncates to 9.0 (Good), never into the 9.0-9.1 gap.
    expect(pm25ToAqi(9.05)).toMatchObject({ aqi: 50, category: 'Good' });
    // 12.0: 51 + (49 / 26.3) * 2.9 = 56.4 -> 56.
    expect(pm25ToAqi(12)).toMatchObject({ aqi: 56, category: 'Moderate' });
    expect(pm25ToAqi(-3).aqi).toBe(0);
    expect(pm25ToAqi(NaN).aqi).toBe(0);
  });
});

describe('AirFire GeoJSON parsing', () => {
  it('parses padded strings and rejects NA, negatives and absurd values', () => {
    expect(parsePm25(' 12.6')).toBe(12.6);
    expect(parsePm25('  3.2')).toBe(3.2);
    expect(parsePm25(7)).toBe(7);
    expect(parsePm25('NA')).toBeNull();
    expect(parsePm25(' na ')).toBeNull();
    expect(parsePm25('')).toBeNull();
    expect(parsePm25(null)).toBeNull();
    expect(parsePm25('-0.5')).toBeNull();
    expect(parsePm25('2500')).toBeNull();
    expect(parsePm25('Infinity')).toBeNull();
    expect(parsePm25('abc')).toBeNull();
  });

  it('reads lastValidUTCTime as UTC', () => {
    expect(parseAirFireTime('2026-11-26 02:00:00')).toBe(Date.UTC(2026, 10, 26, 2, 0, 0));
    expect(parseAirFireTime('2026-13-01 00:00:00')).toBeNull();
    expect(parseAirFireTime('yesterday')).toBeNull();
    expect(parseAirFireTime(undefined)).toBeNull();
  });

  it('keeps fresh, valid stations and prefers the 1 h value over NowCast', () => {
    const list = parseAirFireGeoJson(AIRNOW_FIXTURE, 'airnow', NOW);
    expect(list.map((s) => s.id)).toEqual(['0001770edc620bb8_124000052001', 'nowcast-only']);
    const [a, b] = list;
    expect(a).toMatchObject({
      name: 'Charette',
      network: 'airnow',
      deviceType: 'Monitor',
      lat: 46.4425,
      lon: -72.8928,
      pm25: 14.3,
      pm25_1hr: 14.3,
      pm25Nowcast: 12.6,
      updatedMs: Date.UTC(2026, 10, 26, 2),
      category: 'Moderate',
    });
    expect(b).toMatchObject({ pm25: 3.2, pm25_1hr: null, pm25Nowcast: 3.2, category: 'Good' });
  });

  it('only drops stale stations when nowMs is given', () => {
    const all = parseAirFireGeoJson(AIRNOW_FIXTURE, 'airnow');
    expect(all.map((s) => s.id)).toContain('stale');
    const justFresh = parseAirFireGeoJson(AIRNOW_FIXTURE, 'airnow', Date.UTC(2026, 10, 25, 18) + AQ_STALE_MS);
    expect(justFresh.map((s) => s.id)).toContain('stale');
  });

  it('survives garbage input', () => {
    expect(parseAirFireGeoJson(null, 'clarity')).toEqual([]);
    expect(parseAirFireGeoJson({ features: 'x' }, 'clarity')).toEqual([]);
    expect(parseAirFireGeoJson({ features: [null, 1, { geometry: { type: 'Point', coordinates: ['a', 'b'] } }] }, 'clarity')).toEqual([]);
  });

  it('slims an export to the fields the parser needs without changing the result', () => {
    const slim = slimAirFireGeoJson(AIRNOW_FIXTURE);
    expect(slim.features).toHaveLength(6); // the geometry-less feature is gone
    expect(Object.keys(slim.features[0].properties ?? {})).not.toContain('AQSID');
    expect(Object.keys(slim.features[0].properties ?? {})).not.toContain('timezone');
    expect(parseAirFireGeoJson(slim, 'airnow', NOW)).toEqual(parseAirFireGeoJson(AIRNOW_FIXTURE, 'airnow', NOW));
  });
});

describe('AQ map GeoJSON', () => {
  it('emits one Point per station with the AQI colour, regulatory monitors last', () => {
    const fc = buildAqGeoJson([
      station('a', { lat: 41, lon: -91 }, 40, 'airnow'),
      station('c', { lat: 41.1, lon: -91.1 }, 5, 'clarity'),
    ]);
    expect(fc.features.map((f) => f.properties?.id)).toEqual(['c', 'a']);
    const a = fc.features[1];
    expect(a.geometry).toEqual({ type: 'Point', coordinates: [-91, 41] });
    expect(a.properties).toMatchObject({ network: 'airnow', pm25: 40, pm1h: 40, aqi: 112, category: 'USG', color: '#f97316' });
    expect(a.properties).not.toHaveProperty('nowcast');
  });
});

describe('downwind AQ check', () => {
  const C = { lat: 41.5, lon: -90.5 };
  const at = (km: number, brg = 90) => destination(C, brg, km * 1000);

  it('lists nearby meters closest first and tracks the peak', () => {
    const stations = [
      station('far', at(500), 80),
      station('n2', at(60), 9),
      station('n1', at(10), 6),
      station('n3', at(110, 200), 14),
      station('bg1', at(200), 5),
      station('bg2', at(250, 10), 7),
      station('bg3', at(300, 180), 6),
    ];
    const sm = summarizeDownwindAq(stations, C);
    expect(sm.radiusKm).toBe(120);
    expect(sm.nearby.map((n) => n.station.id)).toEqual(['n1', 'n2', 'n3']);
    expect(sm.nearby[0].distanceKm).toBeCloseTo(10, 1);
    expect(sm.peak?.station.id).toBe('n3');
    expect(sm.backgroundCount).toBe(3);
    expect(sm.backgroundMedian).toBe(6);
    expect(sm.thresholdUgM3).toBe(25);
    expect(sm.elevated).toBe(false);
  });

  it('flags a spike at least 25 µg/m³ and twice the background', () => {
    const bg = [station('b1', at(150), 8), station('b2', at(200, 0), 10), station('b3', at(300, 270), 12)];
    expect(summarizeDownwindAq([station('n', at(30), 24.9), ...bg], C).elevated).toBe(false);
    expect(summarizeDownwindAq([station('n', at(30), 25), ...bg], C).elevated).toBe(true);
    // Hazy region: background 20 -> needs 40.
    const hazy = [station('h1', at(150), 20), station('h2', at(160), 20)];
    const hz = summarizeDownwindAq([station('n', at(30), 35), ...hazy], C);
    expect(hz.thresholdUgM3).toBe(40);
    expect(hz.elevated).toBe(false);
    expect(summarizeDownwindAq([station('n', at(30), 41), ...hazy], C).elevated).toBe(true);
  });

  it('assumes a 12 µg/m³ background when the ring is empty, and never flags with no meters', () => {
    const lone = summarizeDownwindAq([station('n', at(20), 30)], C);
    expect(lone.backgroundMedian).toBeNull();
    expect(lone.thresholdUgM3).toBe(25);
    expect(lone.elevated).toBe(true);
    const none = summarizeDownwindAq([station('bg', at(200), 300)], C);
    expect(none.nearby).toHaveLength(0);
    expect(none.peak).toBeNull();
    expect(none.elevated).toBe(false);
    expect(summarizeDownwindAq([station('n', at(40), 30)], C, 30).nearby).toHaveLength(0);
  });

  it('computes an even-length median', () => {
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBeNull();
  });
});

describe('AQ meters URL flag', () => {
  it('round-trips aq=1 and stays out of the default URL', () => {
    expect(serializeUrlState(DEFAULT_URL_STATE)).not.toContain('aq=');
    const q = serializeUrlState({ ...DEFAULT_URL_STATE, aq: true });
    expect(q).toContain('aq=1');
    expect(parseUrlState(q).aq).toBe(true);
    expect(parseUrlState('?level=500').aq).toBeUndefined();
  });
});
