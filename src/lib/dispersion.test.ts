import { describe, expect, it } from 'vitest';
import { destination, distanceM } from './geo';
import {
  cloudCells,
  depositionCells,
  maxDepositionLoad,
  simulateDispersion,
  SIZE_MIXES,
  terminalVelocityMs,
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

describe('particle settling', () => {
  it('settles larger particles faster', () => {
    const v1 = terminalVelocityMs(1);
    const v10 = terminalVelocityMs(10);
    const v40 = terminalVelocityMs(40);
    expect(v1).toBeGreaterThan(0);
    expect(v10).toBeGreaterThan(v1);
    expect(v40).toBeGreaterThan(v10);
  });

  it('uses mass fractions that sum to one', () => {
    for (const bins of Object.values(SIZE_MIXES)) {
      expect(bins.reduce((s, b) => s + b.massFraction, 0)).toBeCloseTo(1, 12);
    }
  });
});

describe('dispersion mass balance', () => {
  it('conserves lead mass between air and deposition', () => {
    const res = run();
    for (const snap of res.snapshots) {
      expect(snap.airborneKg + snap.depositedKg).toBeCloseTo(1000, 6);
      expect(snap.lostKg).toBeCloseTo(0, 6);
    }
  });

  it('deposits most coarse mass near the source with no wind', () => {
    const res = run({ params: { airborneFraction: 1, releaseHeightM: 15, mix: 'coarse' }, maxHours: 6 });
    const last = res.snapshots[res.snapshots.length - 1];
    expect(last.depositedKg).toBeGreaterThan(700);
    expect(last.maxKm).toBeLessThan(30);
  });

  it('keeps the fine fraction aloft longer than the coarse fraction', () => {
    const fine = run({ params: { airborneFraction: 1, releaseHeightM: 15, mix: 'fine' }, maxHours: 6 });
    const coarse = run({ params: { airborneFraction: 1, releaseHeightM: 15, mix: 'coarse' }, maxHours: 6 });
    const fineLast = fine.snapshots[6];
    const coarseLast = coarse.snapshots[6];
    expect(fineLast.airborneKg).toBeGreaterThan(coarseLast.airborneKg);
  });

  it('advects the cloud downwind', () => {
    const res = run({ wind: east, maxHours: 3, params: { airborneFraction: 1, releaseHeightM: 15, mix: 'fine' } });
    const last = res.snapshots[3];
    expect(last.centroid.lon).toBeGreaterThan(SOURCE.lon + 0.3);
    expect(last.maxKm).toBeGreaterThan(40);
  });

  it('is deterministic for a fixed seed', () => {
    const a = run({ maxHours: 2 });
    const b = run({ maxHours: 2 });
    expect(a.snapshots[2].centroid).toEqual(b.snapshots[2].centroid);
    expect(a.deposition.length).toBe(b.deposition.length);
  });
});

describe('map aggregation', () => {
  it('cloud cells preserve airborne mass', () => {
    const res = run({ maxHours: 3 });
    const snap = res.snapshots[3];
    const cells = cloudCells(snap, 0.1);
    const sum = cells.reduce((s, c) => s + c.massKg, 0);
    expect(sum).toBeCloseTo(snap.airborneKg, 3);
    expect(cells.every((c) => c.rel >= 0 && c.rel <= 1)).toBe(true);
  });

  it('deposition cells accumulate over time', () => {
    const res = run({ maxHours: 6 });
    const h1 = depositionCells(res, 1, 0.1);
    const h6 = depositionCells(res, 6, 0.1);
    const m1 = h1.reduce((s, c) => s + c.massKg, 0);
    const m6 = h6.reduce((s, c) => s + c.massKg, 0);
    expect(m6).toBeGreaterThan(m1);
    expect(maxDepositionLoad(h6)).toBeGreaterThan(0);
    expect(h6.every((c) => c.areaM2 > 0 && c.loadGm2 >= 0)).toBe(true);
  });
});

describe('source term controls', () => {
  it('scales airborne mass with the airborne fraction', () => {
    const full = run({ maxHours: 1 });
    const half = run({ maxHours: 1, params: { airborneFraction: 0.5, releaseHeightM: 15, mix: 'mixed' } });
    expect(full.initialAirborneKg).toBeCloseTo(1000, 6);
    expect(half.initialAirborneKg).toBeCloseTo(500, 6);
    expect(half.retainedKg).toBeCloseTo(500, 6);
    expect(half.snapshots[1].airborneKg + half.snapshots[1].depositedKg).toBeCloseTo(500, 6);
  });

  it('reports the simulation horizon', () => {
    const res = run({ maxHours: 2 });
    expect(res.snapshots).toHaveLength(3);
    expect(res.snapshots[2].t).toBe(T0 + 2 * HOUR);
    expect(res.track).toHaveLength(3);
    expect(res.track[2].leadH).toBe(2);
  });
});

describe('observation anchors', () => {
  const at = (hour: number, obs: { lat: number; lon: number }, weight = 1, maxKm = 100): DispersionAnchor => ({
    timeMs: T0 + hour * HOUR,
    obs,
    weight,
    maxKm,
  });
  const kmApart = (a: { lat: number; lon: number }, b: { lat: number; lon: number }) => distanceM(a, b) / 1000;

  it('restarts at the observation and carries the displacement forward', () => {
    const base = run({ wind: east });
    const obs = destination(base.snapshots[3].centroid, 90, 30_000);
    const anchored = run({ wind: east, anchors: [at(3, obs)] });

    // The run passes through the observed position...
    expect(kmApart(anchored.snapshots[3].centroid, obs)).toBeLessThan(2);
    expect(anchored.anchorsApplied).toHaveLength(1);
    expect(anchored.anchorsApplied[0].km).toBeCloseTo(30, 0);

    // ...and does not drift back: the offset is still there three hours later.
    expect(kmApart(base.snapshots[6].centroid, anchored.snapshots[6].centroid)).toBeGreaterThan(25);
  });

  it('moves the plume before the anchor hour not at all', () => {
    const base = run({ wind: east });
    const obs = destination(base.snapshots[3].centroid, 90, 30_000);
    const anchored = run({ wind: east, anchors: [at(3, obs)] });
    for (const h of [0, 1, 2]) {
      expect(anchored.snapshots[h].centroid).toEqual(base.snapshots[h].centroid);
    }
  });

  it('takes only the weighted share of the observed gap', () => {
    const base = run({ wind: east });
    const obs = destination(base.snapshots[3].centroid, 90, 40_000);
    const anchored = run({ wind: east, anchors: [at(3, obs, 0.5)] });
    expect(anchored.anchorsApplied[0].obsKm).toBeCloseTo(40, 0);
    expect(anchored.anchorsApplied[0].km).toBeCloseTo(20, 0);
  });

  it('caps a single anchor', () => {
    const base = run({ wind: east });
    const obs = destination(base.snapshots[2].centroid, 90, 500_000);
    const anchored = run({ wind: east, anchors: [at(2, obs, 1, 50)] });
    expect(anchored.anchorsApplied[0].km).toBeCloseTo(50, 0);
  });

  it('bounds the cumulative translation across anchors', () => {
    const base = run({ wind: east });
    const first = destination(base.snapshots[2].centroid, 90, 400_000);
    const second = destination(base.snapshots[4].centroid, 90, 800_000);
    const anchored = run({ wind: east, anchors: [at(2, first, 1, 400), at(4, second, 1, 400)], maxShiftKm: 100 });
    expect(anchored.anchorsApplied[0].km).toBeCloseTo(100, 0);
    // The cap holds the magnitude, so the second anchor can only re-aim the
    // correction slightly, not extend it.
    expect(anchored.anchorsApplied[1].km).toBeLessThan(5);
    expect(kmApart(base.snapshots[6].centroid, anchored.snapshots[6].centroid)).toBeLessThan(110);
  });

  it('moves fallout laid before the observation with the plume, ramped from the source pin', () => {
    const coarse = { airborneFraction: 1, releaseHeightM: 15, mix: 'coarse' as const };
    const base = run({ wind: east, params: coarse });
    expect(base.deposition.length).toBeGreaterThan(0);
    const obs = destination(base.snapshots[3].centroid, 180, 40_000);
    const anchored = run({ wind: east, params: coarse, anchors: [at(3, obs)] });
    expect(anchored.deposition.length).toBe(base.deposition.length);
    const shift = (h: number) => {
      const ks = base.deposition.map((e, k) => (e.hour === h ? k : -1)).filter((k) => k >= 0);
      return ks.length ? ks.reduce((s, k) => s + kmApart(base.deposition[k], anchored.deposition[k]), 0) / ks.length : NaN;
    };
    // First-hour debris dropped next to IAAAP stays attached to the source pin...
    expect(shift(1)).toBeLessThan(40 / 3 + 1);
    // ...and the correction grows with time since release, up to the full shift.
    if (!Number.isNaN(shift(3))) expect(shift(3)).toBeGreaterThan(shift(1));
    const all = base.deposition.filter((e) => e.hour <= 3).map((e, k) => kmApart(e, anchored.deposition[k]));
    expect(Math.max(...all)).toBeLessThanOrEqual(40.5);
    expect(Math.max(...all)).toBeGreaterThan(0);
  });

  it('starts a later anchor\'s ramp at the previous observation', () => {
    const coarse = { airborneFraction: 1, releaseHeightM: 15, mix: 'coarse' as const };
    const base = run({ wind: east, params: coarse });
    const first = destination(base.snapshots[2].centroid, 180, 20_000);
    const once = run({ wind: east, params: coarse, anchors: [at(2, first)] });
    const second = destination(once.snapshots[4].centroid, 180, 20_000);
    const twice = run({ wind: east, params: coarse, anchors: [at(2, first), at(4, second)] });
    expect(twice.anchorsApplied[1].km).toBeGreaterThan(15);
    // Deposits laid before the first observation are not moved again by the second.
    for (let k = 0; k < once.deposition.length; k++) {
      if (once.deposition[k].hour > 2) continue;
      expect(kmApart(once.deposition[k], twice.deposition[k])).toBeLessThan(1e-6);
    }
  });

  it('applies nothing when the model already sits on the observation', () => {
    const base = run({ wind: east });
    const anchored = run({ wind: east, anchors: [at(3, base.snapshots[3].centroid)] });
    expect(anchored.anchorsApplied[0].km).toBe(0);
    expect(anchored.snapshots[6].centroid).toEqual(base.snapshots[6].centroid);
  });

  it('leaves mass accounting untouched', () => {
    const base = run({ wind: east });
    const obs = destination(base.snapshots[3].centroid, 45, 30_000);
    const anchored = run({ wind: east, anchors: [at(3, obs)] });
    for (const s of anchored.snapshots) {
      expect(s.airborneKg + s.depositedKg).toBeCloseTo(1000, 6);
    }
  });
});
