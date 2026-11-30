// Accuracy-pass regressions: Canada / Mexico are land, not "Offshore";
// wind-error uncertainty grows with lead time.
import { describe, expect, it } from 'vitest';
import {
  buildPlumeStats,
  isMapLevelAbovePlume,
  LEVEL_ALTITUDE_M,
  neighbourCountry,
  plumeSteeringSummary,
  stateLabel,
  windUncertaintyKm,
  type StatesCollection,
} from './plume';
import { simulateDispersion } from './dispersion';

const IOWA: StatesCollection = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      properties: { name: 'Iowa' },
      geometry: { type: 'Polygon', coordinates: [[[-92, 40], [-90, 40], [-90, 42], [-92, 42], [-92, 40]]] },
    },
  ],
};

describe('neighbour-country labels', () => {
  it('labels Canadian land as Canada', () => {
    expect(stateLabel(49.9, -97.1, IOWA)).toBe('Canada'); // Winnipeg
    expect(stateLabel(43.65, -79.38, IOWA)).toBe('Canada'); // Toronto
    expect(stateLabel(45.5, -73.6, IOWA)).toBe('Canada'); // Montreal
    expect(stateLabel(53.5, -113.5, IOWA)).toBe('Canada'); // Edmonton
    expect(stateLabel(46.2, -63.1, IOWA)).toBe('Canada'); // Charlottetown
  });

  it('labels Mexican land as Mexico', () => {
    expect(stateLabel(25.7, -100.3, IOWA)).toBe('Mexico'); // Monterrey
    expect(stateLabel(19.4, -99.1, IOWA)).toBe('Mexico'); // Mexico City
    expect(stateLabel(20.97, -89.6, IOWA)).toBe('Mexico'); // Merida
    expect(stateLabel(28.6, -106.1, IOWA)).toBe('Mexico'); // Chihuahua
  });

  it('keeps open water Offshore', () => {
    expect(stateLabel(34.9, -66.2, IOWA)).toBe('Offshore'); // Atlantic
    expect(stateLabel(25, -90, IOWA)).toBe('Offshore'); // Gulf of Mexico
    expect(stateLabel(35, -130, IOWA)).toBe('Offshore'); // Pacific
    expect(stateLabel(15, -105, IOWA)).toBe('Offshore'); // Pacific off Mexico
    expect(stateLabel(42, -60, IOWA)).toBe('Offshore'); // south of Nova Scotia
  });

  it('never lets the country outline beat a containing state', () => {
    expect(stateLabel(41, -91, IOWA)).toBe('Iowa');
    expect(stateLabel(41, -91, null)).toBeNull();
    // US side of the border is not Canada / Mexico.
    expect(neighbourCountry(47.5, -100.5)).toBeNull(); // North Dakota
    expect(neighbourCountry(41.5, -81.7)).toBeNull(); // Cleveland
    expect(neighbourCountry(42.9, -78.9)).toBeNull(); // Buffalo
    expect(neighbourCountry(29.4, -98.5)).toBeNull(); // San Antonio
    expect(neighbourCountry(32.7, -117.2)).toBeNull(); // San Diego
    expect(neighbourCountry(31.8, -106.4)).toBeNull(); // El Paso
  });
});

describe('wind-error uncertainty', () => {
  it('grows 3.6 km per hour of lead and is never negative', () => {
    expect(windUncertaintyKm(0)).toBe(0);
    expect(windUncertaintyKm(-5)).toBe(0);
    expect(windUncertaintyKm(24)).toBeCloseTo(86.4, 9);
    expect(windUncertaintyKm(168)).toBeCloseTo(604.8, 9);
  });
});

describe('wet deposition in the HUD stats', () => {
  it('reports washed-out mass, zero when dry', () => {
    const opts = {
      source: { lat: 40.83, lon: -91.28 },
      startMs: Date.UTC(2026, 10, 25, 15),
      maxHours: 3,
      wind: () => ({ u: 4, v: 0 }),
      leadMassKg: 1000,
      params: { airborneFraction: 1, releaseHeightM: 15, mix: 'mixed' as const },
      particlesPerBin: 60,
      seed: 5,
    };
    expect(buildPlumeStats(simulateDispersion(opts), 3).wetDepositedKg).toBe(0);
    const wet = buildPlumeStats(simulateDispersion({ ...opts, precipMmHAt: () => 8 }), 3);
    expect(wet.wetDepositedKg).toBeGreaterThan(0);
    expect(wet.wetDepositedKg).toBeLessThanOrEqual(wet.depositedKg);
  });
});

describe('plume altitude and steering layer', () => {
  it('maps every wind level to its nominal height', () => {
    expect(LEVEL_ALTITUDE_M).toEqual({ '10m': 10, '80m': 80, '850': 1500, '500': 5500, '250': 10400 });
  });

  it('names the levels that actually steer the plume', () => {
    expect(plumeSteeringSummary(120, 40)).toEqual({ label: '10M–80M', recommendedLevel: '80m', maxAltM: 120 });
    expect(plumeSteeringSummary(150, 100).recommendedLevel).toBe('80m');
    expect(plumeSteeringSummary(900, 240)).toEqual({ label: '10M–80M–850', recommendedLevel: '80m', maxAltM: 900 });
    expect(plumeSteeringSummary(2200, 450).recommendedLevel).toBe('850');
    expect(plumeSteeringSummary(4000, 2500)).toEqual({ label: '850–500', recommendedLevel: '850', maxAltM: 4000 });
    expect(plumeSteeringSummary(8000, 6000)).toEqual({ label: '500–250', recommendedLevel: '500', maxAltM: 8000 });
    expect(plumeSteeringSummary(NaN, NaN).recommendedLevel).toBe('80m');
  });

  it('flags upper-air map levels far above a boundary-layer plume', () => {
    // Plume ceiling 1,200 m: 500 / 250 hPa are far above, 850 hPa is not.
    expect(isMapLevelAbovePlume('250', 1200)).toBe(true);
    expect(isMapLevelAbovePlume('500', 1200)).toBe(true);
    expect(isMapLevelAbovePlume('850', 1200)).toBe(false);
    expect(isMapLevelAbovePlume('80m', 1200)).toBe(false);
    // A shallow 100 m plume: 850 hPa (1,500 m) is not > 100 + 1,500, but 500 hPa is.
    expect(isMapLevelAbovePlume('850', 100)).toBe(false);
    expect(isMapLevelAbovePlume('500', 100)).toBe(true);
    // A deep plume reaching 5 km is steered by 500 hPa: no warning there.
    expect(isMapLevelAbovePlume('500', 5000)).toBe(false);
    expect(isMapLevelAbovePlume('250', 5500)).toBe(false);
    expect(isMapLevelAbovePlume('250', 4000)).toBe(true);
  });

  it('exposes the snapshot altitude band in the HUD stats', () => {
    const res = simulateDispersion({
      source: { lat: 40.83, lon: -91.28 },
      startMs: Date.UTC(2026, 10, 25, 15),
      maxHours: 3,
      wind: () => ({ u: 4, v: 0 }),
      leadMassKg: 1000,
      params: { airborneFraction: 1, releaseHeightM: 15, mix: 'mixed' as const },
      particlesPerBin: 60,
      mixingHeightM: 800,
      seed: 5,
    });
    const st = buildPlumeStats(res, 3);
    const snap = res.snapshots[3];
    expect(st.p10AltM).toBe(snap.p10AltM);
    expect(st.medianAltM).toBe(snap.medianAltM);
    expect(st.p90AltM).toBe(snap.p90AltM);
    expect(st.blhM).toBe(800);
    expect(st.p90AltM).toBeGreaterThan(0);
    expect(st.p90AltM).toBeLessThanOrEqual(800);
    expect(isMapLevelAbovePlume('250', st.p90AltM)).toBe(true);
  });
});
