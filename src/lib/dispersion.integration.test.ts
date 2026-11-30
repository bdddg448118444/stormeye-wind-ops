// Wave 2 integration: release-mode source profiles, sustained releases,
// dynamic Pasquill stability, synoptic vertical motion, the live airport-wind
// (ASOS) surface correction and the breathing-zone summary, end to end
// through simulateDispersion and buildPlumeStats.
import { describe, expect, it } from 'vitest';
import { distanceM } from './geo';
import { DEFAULT_PLUME_PARAMS, simulateDispersion, type DispersionOptions, type WindVec } from './dispersion';
import { buildPlumeStats } from './plume';
import { blastCapHeightM, EPA_LEAD_NAAQS_UG_M3 } from './plumePhysics';

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 10, 24, 18);
const SOURCE = { lat: 40.83, lon: -91.28 };
const still = (): WindVec => ({ u: 0, v: 0 });
const east = (): WindVec => ({ u: 5, v: 0 });
const light = (): WindVec => ({ u: 1.5, v: 0 });

function run(patch: Partial<DispersionOptions> = {}) {
  return simulateDispersion({
    source: SOURCE,
    startMs: T0,
    maxHours: 6,
    wind: still,
    leadMassKg: 1000,
    params: { airborneFraction: 1, releaseHeightM: 15, mix: 'mixed' },
    particlesPerBin: 120,
    mixingHeightM: 1000,
    seed: 42,
    ...patch,
  });
}

function expectMassBalance(res: ReturnType<typeof run>) {
  for (const s of res.snapshots) {
    expect(s.airborneKg + s.depositedKg).toBeCloseTo(res.initialAirborneKg, 6);
  }
}

describe('release modes', () => {
  it('keeps the legacy vent split when releaseMode is omitted', () => {
    const res = run();
    expect(res.releaseProfile).toBeNull();
    const z = new Set(Array.from(res.snapshots[0].airZ));
    expect([...z].sort((a, b) => a - b)).toEqual([15, 150, 500]);
    expect(buildPlumeStats(res, 0).releaseSummary).toBeNull();
  });

  it('defaults the app to a blast puff', () => {
    expect(DEFAULT_PLUME_PARAMS.releaseMode).toBe('blast');
    expect(DEFAULT_PLUME_PARAMS.durationMin).toBe(0);
  });

  it('blast starts the cloud on the Church-scaled stem / mid-stem / cap tiers (~500 m cap in 5 m/s wind)', () => {
    const res = run({ wind: east, params: { ...DEFAULT_PLUME_PARAMS, mix: 'mixed' } });
    const prof = res.releaseProfile;
    expect(prof?.mode).toBe('blast');
    expect(prof!.capM).toBeCloseTo(blastCapHeightM(4309, 0.4, 5, 'D', 1000), 6);
    expect(prof!.capM).toBeGreaterThan(400);
    expect(prof!.capM).toBeLessThan(600);
    const snap0 = res.snapshots[0];
    const tiers = prof!.tiers.map((t) => Math.fround(t.zM));
    for (const z of snap0.airZ) expect(tiers).toContain(z);
    // Particle shares follow the 25 / 35 / 40 mass fractions.
    const atCap = Array.from(snap0.airZ).filter((z) => z === tiers[2]).length / snap0.airCount;
    expect(atCap).toBeGreaterThan(0.35);
    expect(atCap).toBeLessThan(0.45);
    expect(snap0.medianAltM).toBeCloseTo(tiers[1], 3);
    const stats = buildPlumeStats(res, 0);
    expect(stats.releaseMode).toBe('blast');
    expect(stats.releaseCapM).toBeCloseTo(prof!.capM, 6);
    expect(stats.releaseSummary).toContain('TNT-eq');
    expectMassBalance(res);
  });

  it('a shallow source mixing lid caps the blast cloud at max(1.15 H, 300 m)', () => {
    const res = run({ wind: east, mixingHeightAt: () => 150, params: { ...DEFAULT_PLUME_PARAMS } });
    expect(res.releaseProfile!.capM).toBeCloseTo(300, 6);
  });

  it('fire and vent modes start above the base height', () => {
    const fire = run({ wind: east, params: { ...DEFAULT_PLUME_PARAMS, releaseMode: 'fire', releaseHeightM: 15 } });
    const vent = run({ wind: east, params: { ...DEFAULT_PLUME_PARAMS, releaseMode: 'vent', releaseHeightM: 100 } });
    expect(fire.releaseProfile!.capM).toBeGreaterThan(15);
    expect(vent.releaseProfile!.capM).toBeCloseTo(110, 6);
    expect(vent.releaseProfile!.baseM).toBeCloseTo(90, 6);
  });
});

describe('sustained release (durationMin)', () => {
  it('holds unreleased mass at the source and conserves mass at every hour', () => {
    const params = { airborneFraction: 1, releaseHeightM: 15, mix: 'fine' as const, durationMin: 60 };
    const res = run({ wind: east, params });
    expectMassBalance(res);
    // Hour 0: everything is still inside the 30 m source patch.
    const s0 = res.snapshots[0];
    for (let k = 0; k < s0.airCount; k++) {
      expect(distanceM(SOURCE, { lat: s0.airLat[k], lon: s0.airLon[k] })).toBeLessThan(200);
    }
    expect(s0.airborneKg).toBeCloseTo(res.initialAirborneKg, 6);
  });

  it('a 60 min release lags the puff by about half an hour of drift', () => {
    const fine = { airborneFraction: 1, releaseHeightM: 15, mix: 'fine' as const };
    const puff = run({ wind: east, params: { ...fine, durationMin: 0 } });
    const slow = run({ wind: east, params: { ...fine, durationMin: 60 } });
    const dPuff = distanceM(SOURCE, puff.snapshots[2].centroid) / 1000;
    const dSlow = distanceM(SOURCE, slow.snapshots[2].centroid) / 1000;
    // 5 m/s = 18 km/h: puff ~36 km at +2 h, the staggered release ~27 km.
    expect(dPuff).toBeGreaterThan(33);
    expect(dPuff - dSlow).toBeGreaterThan(6);
    expect(dPuff - dSlow).toBeLessThan(12);
  });

  it('durationMin 0 is byte-identical to omitting it', () => {
    const a = run({ wind: east });
    const b = run({ wind: east, params: { airborneFraction: 1, releaseHeightM: 15, mix: 'mixed', durationMin: 0 } });
    expect(Array.from(b.snapshots[6].airLat)).toEqual(Array.from(a.snapshots[6].airLat));
  });
});

describe('dynamic Pasquill-Gifford stability', () => {
  it('stays class D (identical spread) when radiation and cloud are unknown', () => {
    const base = run({ wind: light });
    const unknown = run({ wind: light, shortwaveWm2At: () => null, cloudCoverPctAt: () => null });
    expect(unknown.snapshots[6].p90Km).toBe(base.snapshots[6].p90Km);
    expect(base.snapshots.every((s) => s.stability === 'D')).toBe(true);
  });

  it('strong sun spreads the cloud far wider than a clear calm night (A > D > F)', () => {
    const day = run({ wind: light, shortwaveWm2At: () => 800, cloudCoverPctAt: () => 10 });
    const night = run({ wind: light, shortwaveWm2At: () => 0, cloudCoverPctAt: () => 0 });
    const neutral = run({ wind: light });
    expect(day.snapshots[3].stability).toBe('A');
    expect(night.snapshots[3].stability).toBe('F');
    expect(day.snapshots[6].p90Km).toBeGreaterThan(neutral.snapshots[6].p90Km * 1.5);
    expect(night.snapshots[6].p90Km).toBeLessThan(neutral.snapshots[6].p90Km);
    expect(buildPlumeStats(night, 6).stability).toBe('F');
    expectMassBalance(day);
  });
});

describe('synoptic vertical velocity (w850)', () => {
  // An elevated layer above a shallow lid isolates the vertical advection signal.
  const aloft = { params: { airborneFraction: 1, releaseHeightM: 800, mix: 'fine' as const }, mixingHeightM: 200 };

  it('ascent lifts and subsidence lowers the residual-layer cloud', () => {
    const none = run(aloft);
    const up = run({ ...aloft, w850MsAt: () => 0.2 });
    const down = run({ ...aloft, w850MsAt: () => -0.2 });
    expect(up.snapshots[6].medianAltM).toBeGreaterThan(none.snapshots[6].medianAltM + 500);
    expect(down.snapshots[6].medianAltM).toBeLessThan(none.snapshots[6].medianAltM - 300);
  });

  it('subsidence lowers the residual layer smoothly instead of slamming it into the ground', () => {
    const none = run({ ...aloft, maxHours: 1 });
    const res = run({ ...aloft, maxHours: 1, w850MsAt: () => -0.2 });
    // 800 m * exp(-0.2 * 3600 / 1500) ~ 500 m: lower, but still above the 200 m lid.
    expect(res.snapshots[1].depositedKg).toBe(0);
    expect(Math.min(...res.snapshots[1].airZ)).toBeGreaterThan(200);
    expect(res.snapshots[1].medianAltM).toBeLessThan(none.snapshots[1].medianAltM - 200);
    expect(res.snapshots[1].medianAltM).toBeGreaterThan(400);
  });

  it('w = 0 changes nothing', () => {
    const none = run(aloft);
    const zero = run({ ...aloft, w850MsAt: () => 0 });
    expect(Array.from(zero.snapshots[6].airZ)).toEqual(Array.from(none.snapshots[6].airZ));
  });
});

describe('ASOS airport-wind surface correction', () => {
  const nowMs = T0 + 3 * HOUR;

  it('a 5-station westerly bias pushes a surface plume east', () => {
    const res = run({ asosBias: { biasU: 3, biasV: 0, stationCount: 5, nowMs } });
    const c = res.snapshots[6].centroid;
    expect(c.lon).toBeGreaterThan(SOURCE.lon + 0.2);
    expect(Math.abs(c.lat - SOURCE.lat)).toBeLessThan(0.05);
  });

  it('is ignored with fewer than 2 stations', () => {
    const base = run();
    const one = run({ asosBias: { biasU: 3, biasV: 0, stationCount: 1, nowMs } });
    expect(Array.from(one.snapshots[6].airLon)).toEqual(Array.from(base.snapshots[6].airLon));
  });

  it('does not touch mass flying above 800 m', () => {
    const high = { params: { airborneFraction: 1, releaseHeightM: 1500, mix: 'fine' as const }, mixingHeightM: 200 };
    const base = run(high);
    const biased = run({ ...high, asosBias: { biasU: 3, biasV: 0, stationCount: 5, nowMs } });
    expect(distanceM(base.snapshots[6].centroid, biased.snapshots[6].centroid)).toBeLessThan(500);
  });
});

describe('breathing-zone concentration', () => {
  it('reports a near-source ground-level peak against the lead NAAQS', () => {
    const res = run();
    const b = res.snapshots[1].breathing!;
    expect(b.peakUgM3).toBeGreaterThan(0);
    expect(b.naaqsRatio).toBeCloseTo(b.peakUgM3 / EPA_LEAD_NAAQS_UG_M3, 6);
    const stats = buildPlumeStats(res, 1);
    expect(stats.breathingPeakUgM3).toBe(b.peakUgM3);
    expect(stats.breathingNaaqsRatio).toBe(b.naaqsRatio);
  });

  it('is zero when the whole cloud is above 50 m', () => {
    const res = run({ maxHours: 0, params: { airborneFraction: 1, releaseHeightM: 800, mix: 'fine' } });
    expect(res.snapshots[0].breathing!.peakUgM3).toBe(0);
    expect(res.snapshots[0].breathing!.peakAt).toBeNull();
  });
});
