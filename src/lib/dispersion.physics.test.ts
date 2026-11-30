// Accuracy-pass regressions for the particle model: residual-layer physics,
// wet scavenging, path-length spread, mass-weighted P90, horizon flags,
// anchor-group budgets and drift velocity that ignores anchor jumps.
import { describe, expect, it } from 'vitest';
import { destination, distanceM } from './geo';
import {
  massWeightedAltitudes,
  simulateDispersion,
  SNOW_SCAVENGING_MULT,
  wetScavengingPrefactor,
  wetScavengingRate,
  WET_MIN_PRECIP_MM_H,
  type DispersionAnchor,
  type DispersionOptions,
  type WindVec,
} from './dispersion';

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 10, 24, 18);
const SOURCE = { lat: 40.83, lon: -91.28 };
const still = (): WindVec => ({ u: 0, v: 0 });
const east = (): WindVec => ({ u: 5, v: 0 });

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

describe('shallow / nocturnal boundary layer', () => {
  it('keeps an elevated cloud aloft above a collapsed mixing lid instead of grounding it', () => {
    // Old bug: z=500 m with H=100 m reflected to max(0, 2H - z) = 0 and deposited at once.
    const res = run({
      params: { airborneFraction: 1, releaseHeightM: 500, mix: 'fine' },
      mixingHeightM: 100,
      maxHours: 1,
    });
    const h1 = res.snapshots[1];
    expect(h1.airborneKg).toBeGreaterThan(990);
    expect(Math.min(...h1.airZ)).toBeGreaterThan(100);
  });

  it('does not dry-deposit decoupled residual-layer particles', () => {
    const res = run({
      params: { airborneFraction: 1, releaseHeightM: 800, mix: 'fine' },
      mixingHeightAt: () => 60,
      maxHours: 2,
    });
    // Even 15 um lead falls only ~550 m in 2 h, so nothing at 800 m can reach
    // the ground; only dry deposition (wrongly applied aloft) could remove it.
    expect(res.snapshots[2].depositedKg).toBe(0);
  });

  it('reflects inside-PBL particles back under the lid, never into the ground', () => {
    const res = run({
      params: { airborneFraction: 1, releaseHeightM: 15, mix: 'fine' },
      // Lid above all three vent levels (15/150/500 m): every particle starts inside.
      mixingHeightAt: () => 600,
      wind: east,
      maxHours: 6,
    });
    for (const s of res.snapshots.slice(1)) {
      expect(Math.max(...s.airZ)).toBeLessThanOrEqual(600 + 1e-3);
      expect(Math.min(...s.airZ)).toBeGreaterThan(0);
    }
  });

  it('settles a coarse particle out of the residual layer by gravity alone', () => {
    const res = run({
      params: { airborneFraction: 1, releaseHeightM: 500, mix: 'coarse' },
      mixingHeightM: 100,
      maxHours: 2,
    });
    // 40-80 um lead falls 500 m in well under an hour.
    expect(res.snapshots[2].depositedKg).toBeGreaterThan(300);
    for (const s of res.snapshots) expect(s.airborneKg + s.depositedKg).toBeCloseTo(1000, 6);
  });
});

describe('wet deposition', () => {
  it('scales the scavenging rate with size and precipitation as a * P^0.75', () => {
    expect(wetScavengingPrefactor(1)).toBe(3e-5);
    expect(wetScavengingPrefactor(6)).toBe(6e-5);
    expect(wetScavengingPrefactor(40)).toBe(1.2e-4);
    expect(wetScavengingRate(6, WET_MIN_PRECIP_MM_H)).toBe(0);
    expect(wetScavengingRate(6, 0)).toBe(0);
    expect(wetScavengingRate(6, 1)).toBeCloseTo(6e-5, 12);
    expect(wetScavengingRate(6, 16)).toBeCloseTo(6e-5 * 8, 12);
  });

  it('washes out mass in rain, flags the events, and keeps the mass balance exact', () => {
    const dry = run({ params: { airborneFraction: 1, releaseHeightM: 15, mix: 'fine' } });
    const wet = run({ params: { airborneFraction: 1, releaseHeightM: 15, mix: 'fine' }, precipMmHAt: () => 5 });
    const last = wet.snapshots[6];
    expect(last.wetDepositedKg).toBeGreaterThan(50);
    expect(last.depositedKg).toBeGreaterThan(dry.snapshots[6].depositedKg);
    const wetEvents = wet.deposition.filter((e) => e.wet).reduce((s, e) => s + e.massKg, 0);
    expect(wetEvents).toBeCloseTo(last.wetDepositedKg, 9);
    for (const s of wet.snapshots) {
      expect(s.airborneKg + s.depositedKg).toBeCloseTo(1000, 6);
      expect(s.lostKg).toBeCloseTo(0, 6);
      expect(s.wetDepositedKg).toBeLessThanOrEqual(s.depositedKg + 1e-9);
    }
  });

  it('reports zero wet deposition, and an identical run, without rain', () => {
    const base = run({ wind: east });
    const drizzle = run({ wind: east, precipMmHAt: () => WET_MIN_PRECIP_MM_H * 0.8 });
    const noData = run({ wind: east, precipMmHAt: () => null });
    for (const r of [base, drizzle, noData]) {
      expect(r.snapshots.every((s) => s.wetDepositedKg === 0)).toBe(true);
      expect(r.deposition.some((e) => e.wet)).toBe(false);
    }
    expect(drizzle.snapshots[6].centroid).toEqual(base.snapshots[6].centroid);
    expect(noData.snapshots[6].centroid).toEqual(base.snapshots[6].centroid);
  });

  it('does not scavenge above the cloud base', () => {
    const res = run({
      params: { airborneFraction: 1, releaseHeightM: 4000, mix: 'fine' },
      mixingHeightM: 1000,
      precipMmHAt: () => 10,
      maxHours: 1,
    });
    expect(res.snapshots[1].wetDepositedKg).toBe(0);
  });
});

describe('turbulent spread', () => {
  it('keeps growing when the wind curves the plume back toward the source', () => {
    // East for 3 h, then back west: radial distance shrinks, path length does not.
    const reversing = (_l: unknown, _la: number, _lo: number, t: number): WindVec => ({ u: t < T0 + 3 * HOUR ? 5 : -5, v: 0 });
    const res = run({ wind: reversing, params: { airborneFraction: 1, releaseHeightM: 15, mix: 'fine' } });
    expect(distanceM(res.snapshots[6].centroid, SOURCE) / 1000).toBeLessThan(15);
    expect(res.snapshots[6].p90Km).toBeGreaterThan(res.snapshots[3].p90Km * 1.2);
  });

  it('still mixes in a dead calm', () => {
    const res = run({ params: { airborneFraction: 1, releaseHeightM: 15, mix: 'fine' } });
    expect(res.snapshots[6].p90Km).toBeGreaterThan(res.snapshots[1].p90Km);
  });
});

describe('mass-weighted P90', () => {
  it('encloses 90% of the airborne mass, not 90% of the particles', () => {
    const res = run({ wind: east, maxHours: 4 });
    for (const s of res.snapshots.slice(1)) {
      let inside = 0;
      let strictly = 0;
      for (let k = 0; k < s.airCount; k++) {
        const d = distanceM(s.centroid, { lat: s.airLat[k], lon: s.airLon[k] }) / 1000;
        if (d <= s.p90Km + 0.05) inside += s.airMassKg[k];
        if (d < s.p90Km - 0.05) strictly += s.airMassKg[k];
      }
      expect(inside).toBeGreaterThanOrEqual(0.9 * s.airborneKg * (1 - 1e-6));
      expect(strictly).toBeLessThan(0.9 * s.airborneKg);
    }
  });
});

describe('horizon vs depletion flags', () => {
  it('marks only hours beyond the wind horizon as extrapolated', () => {
    const res = run({ wind: east, windEndMs: T0 + 3 * HOUR });
    expect(res.track.map((p) => p.extrapolated)).toEqual([false, false, false, false, true, true, true]);
  });

  it('marks hours with no wind at all as extrapolated', () => {
    const res = run({ wind: () => null });
    expect(res.track[0].extrapolated).toBe(false);
    expect(res.track.slice(1).every((p) => p.extrapolated)).toBe(true);
    expect(res.offGrid).toBe(true);
  });

  it('reports a depleted cloud separately and never as extrapolation', () => {
    const res = run({ wind: east, precipMmHAt: () => 60, params: { airborneFraction: 1, releaseHeightM: 15, mix: 'coarse' } });
    expect(res.depletedHour).not.toBeNull();
    const h = res.depletedHour!;
    expect(res.snapshots[h].airborneKg).toBeLessThan(10);
    expect(res.track.some((p) => p.extrapolated)).toBe(false);
  });

  it('has no depleted hour while the cloud is still aloft', () => {
    expect(run({ wind: east, params: { airborneFraction: 1, releaseHeightM: 15, mix: 'fine' } }).depletedHour).toBeNull();
  });
});

describe('anchor groups and drift velocity', () => {
  const at = (hour: number, obs: { lat: number; lon: number }, group?: string, maxKm = 50): DispersionAnchor => ({
    timeMs: T0 + hour * HOUR,
    obs,
    weight: 1,
    maxKm,
    group,
  });

  it('caps the cumulative shift of one evidence group at a single anchor cap', () => {
    const base = run({ wind: east });
    const first = destination(base.snapshots[2].centroid, 90, 40_000);
    const second = destination(base.snapshots[4].centroid, 90, 80_000);
    const grouped = run({ wind: east, anchors: [at(2, first, 'radar'), at(4, second, 'radar')] });
    const free = run({ wind: east, anchors: [at(2, first), at(4, second)] });
    expect(grouped.anchorsApplied[0].km).toBeCloseTo(40, 0);
    expect(grouped.anchorsApplied[1].km).toBeCloseTo(10, 0);
    expect(free.anchorsApplied[1].km).toBeCloseTo(40, 0);
  });

  it('lets distinct groups add, still under the global ceiling', () => {
    const base = run({ wind: east });
    const first = destination(base.snapshots[2].centroid, 90, 40_000);
    const second = destination(base.snapshots[4].centroid, 90, 80_000);
    const res = run({ wind: east, anchors: [at(2, first, 'radar'), at(4, second, 'alert')], maxShiftKm: 60 });
    expect(res.anchorsApplied[0].km).toBeCloseTo(40, 0);
    expect(res.anchorsApplied[1].km).toBeCloseTo(20, 0);
  });

  it('reports wind drift, not the observation jump, as the track velocity', () => {
    const base = run({ wind: east, params: { airborneFraction: 1, releaseHeightM: 15, mix: 'fine' } });
    const obs = destination(base.snapshots[3].centroid, 0, 30_000);
    const anchored = run({
      wind: east,
      params: { airborneFraction: 1, releaseHeightM: 15, mix: 'fine' },
      anchors: [at(3, obs, 'radar', 100)],
    });
    expect(distanceM(anchored.snapshots[3].centroid, obs) / 1000).toBeLessThan(2);
    for (const h of [2, 3, 4]) {
      const p = anchored.track[h];
      expect(Math.abs(p.headingDeg - 90)).toBeLessThan(5);
      expect(p.speedMs).toBeCloseTo(base.track[h].speedMs, 0);
      expect(Math.hypot(p.u, p.v)).toBeCloseTo(p.speedMs, 9);
    }
  });
});

describe('plume altitude statistics', () => {
  it('walks cumulative mass, not particle counts, for P10 / median / P90', () => {
    // Heights deliberately unsorted; the 400 m particle carries half the mass.
    const z = [900, 100, 400, 200, 1600];
    const kg = [1, 1, 5, 1, 2];
    const a = massWeightedAltitudes(z, kg);
    // Sorted: 100(1) 200(1) 400(5) 900(1) 1600(2) -> cumulative 1,2,7,8,10.
    expect(a.p10AltM).toBe(100);
    expect(a.medianAltM).toBe(400);
    expect(a.p90AltM).toBe(1600);
    expect(a.p10AltM).toBeLessThanOrEqual(a.medianAltM);
    expect(a.medianAltM).toBeLessThanOrEqual(a.p90AltM);
  });

  it('is zero when no mass is aloft and ignores zero-mass entries', () => {
    expect(massWeightedAltitudes([], [])).toEqual({ p10AltM: 0, medianAltM: 0, p90AltM: 0 });
    expect(massWeightedAltitudes([300, 5000], [0, 0])).toEqual({ p10AltM: 0, medianAltM: 0, p90AltM: 0 });
    expect(massWeightedAltitudes([300, 5000], [2, 0])).toEqual({ p10AltM: 300, medianAltM: 300, p90AltM: 300 });
  });

  it('reports the vent split at release and a boundary-layer plume later', () => {
    const res = run({ wind: east, maxHours: 6 });
    const s0 = res.snapshots[0];
    // 70% of the mass starts at the 15 m vent, 20% at 150 m, 10% at 500 m.
    expect(s0.p10AltM).toBe(15);
    expect(s0.medianAltM).toBe(15);
    expect(s0.p90AltM).toBeGreaterThanOrEqual(150);
    expect(s0.p90AltM).toBeLessThanOrEqual(500);
    for (const s of res.snapshots) {
      expect(s.p10AltM).toBeLessThanOrEqual(s.medianAltM);
      expect(s.medianAltM).toBeLessThanOrEqual(s.p90AltM);
      // A 1 km mixed layer caps the plume ceiling.
      expect(s.p90AltM).toBeLessThanOrEqual(1000);
      expect(s.blhM).toBe(1000);
    }
    expect(res.snapshots[6].medianAltM).toBeGreaterThan(s0.medianAltM);
  });

  it('matches a direct mass-weighted percentile of the snapshot particles', () => {
    const s = run({ wind: east, maxHours: 3 }).snapshots[3];
    const items = Array.from(s.airZ, (z, k) => ({ z, kg: s.airMassKg[k] })).sort((a, b) => a.z - b.z);
    const total = items.reduce((t, e) => t + e.kg, 0);
    let acc = 0;
    let median = 0;
    for (const e of items) {
      acc += e.kg;
      median = e.z;
      if (acc >= 0.5 * total * (1 - 1e-12)) break;
    }
    expect(s.medianAltM).toBeCloseTo(median, 3);
  });

  it('samples the mixing lid at the centroid, falling back to mixingHeightM', () => {
    const res = run({ wind: east, maxHours: 2, mixingHeightAt: (_la, lo) => (lo > -91.2 ? 1800 : 600) });
    expect(res.snapshots[0].blhM).toBe(600);
    // 5 m/s east for 2 h = 36 km: centroid past -91.2 degrees.
    expect(res.snapshots[2].blhM).toBe(1800);
    const fallback = run({ maxHours: 1, mixingHeightAt: () => null, mixingHeightM: 750 });
    expect(fallback.snapshots[1].blhM).toBe(750);
  });
});

describe('snow scavenging', () => {
  it('treats falling snow as 2.5x more efficient than rain per mm of liquid water', () => {
    expect(SNOW_SCAVENGING_MULT).toBe(2.5);
    // Rain only: identical to the legacy two-argument call.
    expect(wetScavengingRate(6, 4, 0)).toBe(wetScavengingRate(6, 4));
    expect(wetScavengingRate(6, 4, 0, 1)).toBeCloseTo(6e-5 * Math.pow(4, 0.75), 12);
    // 2 mm/h of liquid, all of it snow (2 cm/h at 10:1): effective 5 mm/h.
    expect(wetScavengingRate(6, 2, 2)).toBeCloseTo(6e-5 * Math.pow(5, 0.75), 12);
    // Mixed: 3 mm/h total, 1 cm/h snow -> 2 mm rain + 2.5 x 1 mm snow = 4.5.
    expect(wetScavengingRate(6, 3, 1)).toBeCloseTo(6e-5 * Math.pow(4.5, 0.75), 12);
    // Snow water can never exceed the total precipitation.
    expect(wetScavengingRate(6, 1, 5)).toBeCloseTo(6e-5 * Math.pow(2.5, 0.75), 12);
    // Snowfall with an empty precipitation field still scavenges.
    expect(wetScavengingRate(6, 0, 1)).toBeCloseTo(6e-5 * Math.pow(2.5, 0.75), 12);
    // Light snow below the drizzle floor after the multiplier stays dry.
    expect(wetScavengingRate(6, 0.01, 0.01)).toBe(0);
    // Material factor scales the result; snow beats rain at the same liquid rate.
    expect(wetScavengingRate(6, 2, 0, 2.2)).toBeCloseTo(2.2 * wetScavengingRate(6, 2), 12);
    expect(wetScavengingRate(1, 2, 2)).toBeGreaterThan(wetScavengingRate(1, 2, 0) * 1.9);
    expect(wetScavengingRate(6, 2, -3)).toBe(wetScavengingRate(6, 2));
  });

  it('washes out more in snow than in rain at the same liquid rate and tracks the snowpack share', () => {
    const params = { airborneFraction: 1, releaseHeightM: 15, mix: 'fine' as const };
    const rain = run({ params, precipMmHAt: () => 1 });
    const snow = run({ params, precipMmHAt: () => 1, snowfallCmHAt: () => 1 });
    const r6 = rain.snapshots[6];
    const s6 = snow.snapshots[6];
    expect(s6.wetDepositedKg).toBeGreaterThan(r6.wetDepositedKg * 1.3);
    expect(r6.snowDepositedKg).toBe(0);
    expect(s6.snowDepositedKg).toBeCloseTo(s6.wetDepositedKg, 9);
    const snowEvents = snow.deposition.filter((e) => e.snow).reduce((a, e) => a + e.massKg, 0);
    expect(snowEvents).toBeCloseTo(s6.snowDepositedKg, 9);
    expect(snow.deposition.filter((e) => e.snow).every((e) => e.wet)).toBe(true);
    for (const s of snow.snapshots) {
      expect(s.airborneKg + s.depositedKg).toBeCloseTo(snow.initialAirborneKg, 6);
      expect(s.snowDepositedKg).toBeLessThanOrEqual(s.wetDepositedKg + 1e-9);
    }
  });

  it('counts only snowfall above 0.05 cm/h as snowpack scavenging', () => {
    const params = { airborneFraction: 1, releaseHeightM: 15, mix: 'fine' as const };
    const flurries = run({ params, precipMmHAt: () => 3, snowfallCmHAt: () => 0.04 });
    expect(flurries.snapshots[6].wetDepositedKg).toBeGreaterThan(0);
    expect(flurries.snapshots[6].snowDepositedKg).toBe(0);
  });

  it('is a no-op without snowfall data (identical to the rain-only run)', () => {
    const params = { airborneFraction: 1, releaseHeightM: 15, mix: 'fine' as const };
    const base = run({ wind: east, params, precipMmHAt: () => 2 });
    const zero = run({ wind: east, params, precipMmHAt: () => 2, snowfallCmHAt: () => 0 });
    const none = run({ wind: east, params, precipMmHAt: () => 2, snowfallCmHAt: () => null });
    for (const r of [zero, none]) {
      expect(r.snapshots[6].centroid).toEqual(base.snapshots[6].centroid);
      expect(r.snapshots[6].wetDepositedKg).toBe(base.snapshots[6].wetDepositedKg);
      expect(r.snapshots[6].snowDepositedKg).toBe(0);
    }
  });
});
