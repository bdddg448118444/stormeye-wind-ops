import { describe, expect, it } from 'vitest';
import {
  PLUME_ANCHOR_COLOR,
  buildCompareMaterialsGeoJson,
  buildPlumeAnchorFeatures,
  buildPlumeCloudFeature,
  buildPlumeDaySeries,
  buildPlumeDepositionFeature,
  buildPlumeStats,
  buildPlumeTrackFeatures,
  buildPlumeWaypoints,
  elapsedPlumeHour,
  nearestStateName,
  stateAt,
  roundHourMs,
  stateLabel,
  todaySourceHourMs,
  type StatesCollection,
} from './plume';
import { parseSavedPlumeEvent } from './plumeStorage';
import { PLUME_COMPARE_ORDER, PLUME_MATERIAL_COLORS } from './plumeMaterials';
import { simulateDispersion, type DispersionSnapshot } from './dispersion';
import type { TrackPoint } from './trajectory';
import { pointInRing } from '../test/fixtures';

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 10, 24, 18);

function eastwardTrack(): TrackPoint[] {
  return Array.from({ length: 8 }, (_, i) => ({
    lat: 40,
    lon: -100 + i * 2,
    t: T0 + i * 24 * HOUR,
    leadH: i * 24,
    u: 10,
    v: 0,
    speedMs: 10,
    headingDeg: 90,
    extrapolated: false,
  }));
}

function homeTrack(): TrackPoint[] {
  return Array.from({ length: 8 }, (_, i) => ({
    lat: 40.5,
    lon: -91 + i * 0.25,
    t: T0 + i * 24 * HOUR,
    leadH: i * 24,
    u: 10,
    v: 0,
    speedMs: 10,
    headingDeg: 90,
    extrapolated: false,
  }));
}

const IOWA: StatesCollection = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      properties: { name: 'Iowa' },
      geometry: {
        type: 'Polygon',
        coordinates: [
          [
            [-92, 40],
            [-90, 40],
            [-90, 42],
            [-92, 42],
            [-92, 40],
          ],
        ],
      },
    },
  ],
};

function snapshotAt(hour: number): DispersionSnapshot {
  return {
    hour,
    t: T0 + hour * HOUR,
    airLat: Float32Array.from([40.1, 40.2, 40.3]),
    airLon: Float32Array.from([-91.1, -91.05, -91]),
    airZ: Float32Array.from([100, 200, 300]),
    airMassKg: Float32Array.from([1, 2, 3]),
    airSizeUm: Float32Array.from([1, 2, 6]),
    airCount: 3,
    centroid: { lat: 40.2, lon: -91.05 },
    p90Km: 12,
    maxKm: 20,
    airborneKg: 6,
    depositedKg: 4,
    wetDepositedKg: 0,
    snowDepositedKg: 0,
    lostKg: 0,
    phase: 'near-field',
    p10AltM: 100,
    medianAltM: 200,
    p90AltM: 300,
    blhM: 1000,
  };
}

describe('plume map geometry', () => {
  it('builds one continuous mass-centroid line', () => {
    const fc = buildPlumeTrackFeatures(eastwardTrack());
    expect(fc.features).toHaveLength(1);
    expect(fc.features[0].properties?.kind).toBe('track');
    const coords = (fc.features[0].geometry as GeoJSON.LineString).coordinates;
    expect(coords).toHaveLength(8);
    expect(coords[0]).toEqual([-100, 40]);
    expect(coords[7]).toEqual([-86, 40]);
  });

  it('splits the plume track into solid history and dashed forecast at nowMs', () => {
    const fc = buildPlumeTrackFeatures(eastwardTrack(), T0 + 36 * HOUR);
    expect(fc.features.map((f) => f.properties?.kind)).toEqual(['track-past', 'track']);
    const past = (fc.features[0].geometry as GeoJSON.LineString).coordinates;
    const fwd = (fc.features[1].geometry as GeoJSON.LineString).coordinates;
    // Split point at +36h (lon -97) joins the two lines seamlessly.
    expect(past[past.length - 1]).toEqual([-97, 40]);
    expect(fwd[0]).toEqual([-97, 40]);
    expect(elapsedPlumeHour(T0, T0 + 36 * HOUR)).toBe(36);
    expect(elapsedPlumeHour(T0, T0 - HOUR)).toBeNull();
    expect(elapsedPlumeHour(T0, T0 + 200 * HOUR)).toBeNull();
  });

  it('validates saved plume events cleanly', () => {
    const ok = parseSavedPlumeEvent({
      enabled: true,
      source: { lat: 40.83, lon: -91.28, label: 'IAAAP · Middletown, IA' },
      startMs: T0,
      params: { airborneFraction: 0.75, releaseHeightM: 100, mix: 'fine' },
      savedAt: T0 + 1000,
    });
    expect(ok?.source.label).toBe('IAAAP · Middletown, IA');
    expect(ok?.params.mix).toBe('fine');
    // Events saved before release modes existed default to a blast puff.
    expect(ok?.params.releaseMode).toBe('blast');
    expect(ok?.params.durationMin).toBe(0);
    const fire = parseSavedPlumeEvent({
      source: { lat: 40.83, lon: -91.28, label: 'x' },
      startMs: T0,
      params: { airborneFraction: 1, releaseHeightM: 15, mix: 'mixed', releaseMode: 'fire', durationMin: 60 },
    });
    expect(fire?.params.releaseMode).toBe('fire');
    expect(fire?.params.durationMin).toBe(60);
    expect(parseSavedPlumeEvent({ bad: true })).toBeNull();
    // Events saved before the material filter default to lead; known ids persist.
    expect(ok?.params.material).toBe('pb');
    const du = parseSavedPlumeEvent({
      source: { lat: 40.83, lon: -91.28, label: 'x' },
      startMs: T0,
      params: { airborneFraction: 1, releaseHeightM: 15, mix: 'mixed', material: 'du' },
      hour: 300,
    });
    expect(du?.params.material).toBe('du');
    expect(du?.hour).toBe(168);
    const junk = parseSavedPlumeEvent({
      source: { lat: 40.83, lon: -91.28, label: 'x' },
      startMs: T0,
      params: { airborneFraction: 1, releaseHeightM: 15, mix: 'mixed', material: 'uranium-235' },
    });
    expect(junk?.params.material).toBe('pb');
  });

  it('draws closed cloud cells with normalised opacity', () => {
    const fc = buildPlumeCloudFeature(snapshotAt(1), 0.1);
    expect(fc.features.length).toBeGreaterThan(0);
    expect(fc.features.every((f) => f.properties?.kind === 'cloud')).toBe(true);
    expect(fc.features.every((f) => f.properties?.rel >= 0 && f.properties?.rel <= 1)).toBe(true);
    // Cells come back heaviest first; total airborne mass is preserved.
    const masses = fc.features.map((f) => f.properties?.massKg as number);
    expect(masses).toEqual([...masses].sort((a, b) => b - a));
    expect(masses.reduce((a, b) => a + b, 0)).toBeCloseTo(6, 5);
    expect(fc.features[0].properties?.rel).toBeCloseTo(1, 6);
    const ring = (fc.features[0].geometry as GeoJSON.Polygon).coordinates[0] as [number, number][];
    expect(ring[0]).toEqual(ring[ring.length - 1]);
    // The heaviest particle (40.3, -91.0, 3 kg) sits in the heaviest cell. Test the
    // cell's interior centre, not a shared edge where ray casting is strict.
    const cLon = (ring[0][0] + ring[2][0]) / 2;
    const cLat = (ring[0][1] + ring[2][1]) / 2;
    expect(pointInRing(cLon, cLat, ring)).toBe(true);
    expect(Math.abs(cLat - 40.3)).toBeLessThanOrEqual(0.1);
    expect(Math.abs(cLon - -91.0)).toBeLessThanOrEqual(0.1);
  });

  it('clamps far-tail deposition below the colour ramp to zero', () => {
    const fc = buildPlumeDepositionFeature(
      [
        { lat: 40.2, lon: -91.1, massKg: 1, areaM2: 1e8, loadGm2: 1 },
        { lat: 41.2, lon: -90.1, massKg: 1e-6, areaM2: 1e8, loadGm2: 1e-6 },
      ],
      0.1,
    );
    expect(fc.features[0].properties?.rel).toBe(1);
    expect(fc.features[1].properties?.rel).toBe(0);
  });

  it('draws deposition cells with a load field', () => {
    const fc = buildPlumeDepositionFeature(
      [
        { lat: 40.2, lon: -91.1, massKg: 2, areaM2: 1e8, loadGm2: 0.02 },
        { lat: 40.3, lon: -91.0, massKg: 4, areaM2: 1e8, loadGm2: 0.04 },
      ],
      0.1,
    );
    expect(fc.features).toHaveLength(2);
    expect(fc.features.every((f) => f.properties?.kind === 'deposit')).toBe(true);
    expect(fc.features[1].properties?.rel).toBeCloseTo(1, 6);
    // Half the peak load is 0.30 decades down on a 4-decade ramp.
    expect(fc.features[0].properties?.rel).toBeCloseTo(1 - Math.log10(2) / 4, 6);
    expect(fc.features[0].properties?.loadGm2).toBeCloseTo(0.02, 6);
  });
});

describe('state lookup and waypoints', () => {
  it('finds the containing state and falls back to the nearest centroid', () => {
    expect(stateAt(41, -91, IOWA)).toBe('Iowa');
    expect(stateAt(39, -91, IOWA)).toBeNull();
    expect(nearestStateName(39, -91, IOWA)).toBe('Iowa');
    expect(nearestStateName(41, -91, null)).toBeNull();
  });

  it('never names a state for a plume that is far offshore', () => {
    // 34.9N 66.2W is open Atlantic, ~1000 km from the nearest state centre.
    expect(nearestStateName(34.9, -66.2, IOWA)).toBeNull();
    expect(stateLabel(34.9, -66.2, IOWA)).toBe('Offshore');
    expect(stateLabel(41, -91, IOWA)).toBe('Iowa');
    expect(stateLabel(41, -91, null)).toBeNull();
  });

  it('produces daily waypoints with state, distance and model spread', () => {
    const wps = buildPlumeWaypoints(homeTrack(), IOWA, (h) => h / 2);
    expect(wps).toHaveLength(7);
    expect(wps[0].leadH).toBe(6);
    expect(wps[wps.length - 1].leadH).toBe(168);
    expect(wps[0].state).toBe('Iowa');
    expect(wps[0].distanceKm).toBeGreaterThan(0);
    expect(wps[0].bearing).toBeGreaterThan(80);
    expect(wps[0].spreadKm).toBe(3);
    expect(wps[wps.length - 1].spreadKm).toBe(84);
  });

  it('filters the daily table to 24/48/72/120/168 h', () => {
    const days = buildPlumeDaySeries(eastwardTrack(), IOWA, (h) => h / 2);
    expect(days.map((d) => d.leadH)).toEqual([24, 48, 72, 120, 168]);
    expect(days[0].spreadKm).toBe(12);
  });

  it('measures waypoint distance/bearing from a custom source and computes Iowa 9 AM CT', () => {
    const custom = { lat: 40, lon: -100 };
    const days = buildPlumeDaySeries(eastwardTrack(), IOWA, () => 5, custom);
    expect(days[0].bearing).toBeGreaterThan(88);
    expect(days[0].bearing).toBeLessThan(91);
    expect(days[0].distanceKm).toBeGreaterThan(150);
    expect(days[0].distanceKm).toBeLessThan(200);
    // Nov 25, 2026 in CST (UTC-6): 09:00 CST = 15:00 UTC.
    expect(todaySourceHourMs(9, Date.UTC(2026, 10, 25, 12, 30))).toBe(Date.UTC(2026, 10, 25, 15, 0));
    expect(roundHourMs(Date.UTC(2026, 10, 25, 12, 31))).toBe(Date.UTC(2026, 10, 25, 13, 0));
  });
});

describe('plume stats', () => {
  it('summarises the current hour without changing source mass', () => {
    const result = simulateDispersion({
      source: { lat: 40.83, lon: -91.28 },
      startMs: T0,
      maxHours: 2,
      wind: () => ({ u: 3, v: 0 }),
      leadMassKg: 1000,
      params: { airborneFraction: 0.5, releaseHeightM: 15, mix: 'mixed' },
      particlesPerBin: 60,
      seed: 7,
    });
    const stats = buildPlumeStats(result, 2);
    expect(stats.totalLeadKg).toBe(1000);
    expect(stats.initialAirborneKg).toBe(500);
    expect(stats.retainedKg).toBe(500);
    expect(stats.airborneKg + stats.depositedKg).toBeCloseTo(500, 6);
    expect(stats.airbornePct + stats.depositedPct).toBeCloseTo(100, 6);
    expect(stats.maxDepositionGm2).toBeGreaterThan(0);
  });
});

describe('observation anchor features', () => {
  const marks = [
    {
      kind: 'radar' as const,
      hour: 6,
      label: '+6h echo',
      obs: { lat: 40.9, lon: -90.9 },
      model: { lat: 40.8, lon: -91.1 },
      obsKm: 18,
      km: 9,
    },
    {
      kind: 'alert' as const,
      hour: 9,
      label: 'Hazmat',
      obs: { lat: 40.5, lon: -90.5 },
      model: { lat: 40.6, lon: -90.7 },
      obsKm: 20,
      km: 7,
    },
  ];

  it('draws a ring at each observation and a link from the model position', () => {
    const fc = buildPlumeAnchorFeatures(marks);
    expect(fc.features).toHaveLength(4);
    const [link, ring, link2, ring2] = fc.features;
    expect(link.properties).toMatchObject({ kind: 'obs-link', color: PLUME_ANCHOR_COLOR.radar });
    expect(ring.properties).toMatchObject({ kind: 'obs-anchor', hour: 6, km: 9 });
    expect(ring.geometry).toEqual({ type: 'Point', coordinates: [-90.9, 40.9] });
    expect(link.geometry).toEqual({ type: 'LineString', coordinates: [[-91.1, 40.8], [-90.9, 40.9]] });
    expect(ring2.properties).toMatchObject({ kind: 'obs-anchor', hour: 9, color: PLUME_ANCHOR_COLOR.alert });
    expect(link2.properties).toMatchObject({ kind: 'obs-link' });
  });

  it('is empty without anchors', () => {
    expect(buildPlumeAnchorFeatures([]).features).toEqual([]);
  });
});

describe('map opacity scales', () => {
  const scaled = (k: number): DispersionSnapshot => {
    const s = snapshotAt(1);
    return { ...s, airMassKg: Float32Array.from([1 * k, 2 * k, 3 * k]), airborneKg: 6 * k };
  };

  it('gives the airborne cloud the same contrast whatever the mass unit', () => {
    // A 100 kg screen and a 3,000 kg run with the same shape must look the same.
    const small = buildPlumeCloudFeature(scaled(0.01)).features.map((f) => f.properties?.rel as number);
    const big = buildPlumeCloudFeature(scaled(1000)).features.map((f) => f.properties?.rel as number);
    expect(small).toHaveLength(big.length);
    small.forEach((r, i) => expect(r).toBeCloseTo(big[i], 6));
    expect(Math.max(...small)).toBe(1);
    expect(Math.min(...small)).toBeLessThan(1);
  });

  it('puts all five materials on one shared scale in Compare All', () => {
    const empty = { type: 'FeatureCollection' as const, features: [] };
    const dep = (loadGm2: number) =>
      buildPlumeDepositionFeature([{ lat: 40.85, lon: -91.25, massKg: loadGm2 * 1e5, areaM2: 1e8, loadGm2 }]);
    const items = [
      // Gas: a trace of dry fallout (0.001% of its release in one cell)...
      { material: 'gas' as const, short: 'Gas', color: '#c084fc', cloud: empty, deposition: dep(1e-6), track: [], pos: null, releasedKg: 1000 },
      // ...DU: half its release on the ground next to the source.
      { material: 'du' as const, short: 'DU', color: '#a3e635', cloud: empty, deposition: dep(5e-4), track: [], pos: null, releasedKg: 100 },
    ];
    // Each material alone is its own peak (rel 1)...
    expect(items[0].deposition.features[0].properties?.rel).toBe(1);
    const fc = buildCompareMaterialsGeoJson(items, { showCloud: true, showDeposit: true });
    const rel = (m: string) => fc.features.find((f) => f.properties?.material === m && f.properties?.kind === 'compare-deposit')?.properties?.rel;
    // ...but together the heavy DU fallout is the bright one and the gas trace is faint.
    expect(rel('du')).toBe(1);
    expect(rel('gas')).toBeLessThan(0.3);
    // Without release masses the per-material scale is kept.
    const legacy = buildCompareMaterialsGeoJson(
      items.map(({ releasedKg: _r, ...rest }) => rest),
      { showCloud: true, showDeposit: true },
    );
    expect(legacy.features.every((f) => f.properties?.rel === 1)).toBe(true);
  });

  it('handles zero airborne mass, zero deposition, single cell, extreme loads and all 5 distinct materials cleanly', () => {
    const emptySnap: DispersionSnapshot = {
      ...snapshotAt(24),
      airLat: new Float32Array(0),
      airLon: new Float32Array(0),
      airZ: new Float32Array(0),
      airMassKg: new Float32Array(0),
      airSizeUm: new Float32Array(0),
      airCount: 0,
      airborneKg: 0,
    };
    expect(buildPlumeCloudFeature(emptySnap).features).toEqual([]);
    expect(buildPlumeDepositionFeature([]).features).toEqual([]);

    // Single cell: peak relative brightness is 1.
    const oneCellSnap: DispersionSnapshot = {
      ...snapshotAt(0),
      airLat: Float32Array.from([40.83]),
      airLon: Float32Array.from([-91.28]),
      airZ: Float32Array.from([120]),
      airMassKg: Float32Array.from([50]),
      airSizeUm: Float32Array.from([2]),
      airCount: 1,
      airborneKg: 50,
    };
    const oneCloud = buildPlumeCloudFeature(oneCellSnap);
    expect(oneCloud.features).toHaveLength(1);
    expect(oneCloud.features[0].properties?.rel).toBe(1);

    // Extreme 12-decade load span stays finite inside [0, 1].
    const extremeDep = buildPlumeDepositionFeature([
      { lat: 40.85, lon: -91.25, massKg: 1000, areaM2: 1e6, loadGm2: 1e3 },
      { lat: 41.85, lon: -90.25, massKg: 1e-9, areaM2: 1e6, loadGm2: 1e-9 },
    ]);
    expect(extremeDep.features[0].properties?.rel).toBe(1);
    expect(extremeDep.features[1].properties?.rel).toBe(0);

    // All 5 materials in Compare All have distinct colours and respect layer toggles.
    const colors = new Set(Object.values(PLUME_MATERIAL_COLORS));
    expect(colors.size).toBe(5);
    const track = eastwardTrack().slice(0, 2);
    const five = PLUME_COMPARE_ORDER.map((id, idx) => ({
      material: id,
      short: id.toUpperCase(),
      color: PLUME_MATERIAL_COLORS[id],
      cloud: idx === 4 ? { type: 'FeatureCollection' as const, features: [] } : oneCloud,
      deposition: idx === 0 ? { type: 'FeatureCollection' as const, features: [] } : extremeDep,
      track,
      pos: track[1],
      releasedKg: (idx + 1) * 100,
    }));
    const bothOff = buildCompareMaterialsGeoJson(five, { showCloud: false, showDeposit: false });
    expect(bothOff.features.some((f) => f.properties?.kind === 'compare-cloud' || f.properties?.kind === 'compare-deposit')).toBe(false);
    expect(bothOff.features.filter((f) => f.properties?.kind === 'compare-track')).toHaveLength(5);
    expect(bothOff.features.filter((f) => f.properties?.kind === 'compare-pos')).toHaveLength(5);

    const bothOn = buildCompareMaterialsGeoJson(five, { showCloud: true, showDeposit: true });
    for (const f of bothOn.features) {
      if (f.properties?.rel !== undefined) {
        expect(Number.isFinite(f.properties.rel)).toBe(true);
        expect(f.properties.rel).toBeGreaterThanOrEqual(0);
        expect(f.properties.rel).toBeLessThanOrEqual(1);
      }
    }

    // Saved plume events persist compareAll cleanly.
    const savedAll = parseSavedPlumeEvent({
      enabled: true,
      source: { lat: 40.83, lon: -91.28, label: 'IAAAP' },
      startMs: T0,
      params: { airborneFraction: 1, releaseHeightM: 15, mix: 'mixed', material: 'pb' },
      compareAll: true,
    });
    expect(savedAll?.compareAll).toBe(true);
  });
});
