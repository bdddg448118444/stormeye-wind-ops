// Source-term and boundary-layer physics: release profiles, Pasquill
// stability, Briggs sigma curves, vertical motion and breathing-zone
// concentration.
import { describe, expect, it } from 'vitest';
import { metresPerDegree } from './geo';
import {
  BLAST_CAP_MAX_M,
  BLAST_CAP_MIN_M,
  blastCapHeightM,
  breathingZoneStats,
  briggsFireRiseM,
  EPA_LEAD_NAAQS_UG_M3,
  estimateReleaseProfile,
  MAX_VERTICAL_MS,
  pasquillClass,
  sigmaYForClass,
  sigmaZForClass,
  STABILITY_CLASSES,
  verticalAdvectionMs,
  type ReleaseInput,
  type ReleaseProfile,
} from './plumePhysics';

const base: ReleaseInput = {
  mode: 'blast',
  releaseHeightM: 15,
  windMs: 2,
  stability: 'D',
  mixingHeightM: 1000,
};

function profile(patch: Partial<ReleaseInput> = {}): ReleaseProfile {
  return estimateReleaseProfile({ ...base, ...patch });
}

function sumFractions(p: ReleaseProfile): number {
  return p.tiers.reduce((s, t) => s + t.fraction, 0);
}

function expectWellFormed(p: ReleaseProfile) {
  expect(sumFractions(p)).toBeCloseTo(1, 12);
  for (let i = 1; i < p.tiers.length; i++) expect(p.tiers[i].zM).toBeGreaterThanOrEqual(p.tiers[i - 1].zM);
  for (const t of p.tiers) {
    expect(t.zM).toBeGreaterThanOrEqual(0);
    expect(t.fraction).toBeGreaterThan(0);
  }
  expect(p.capM).toBe(p.tiers[p.tiers.length - 1].zM);
  expect(p.baseM).toBe(p.tiers[0].zM);
  expect(p.medianStartM).toBeGreaterThanOrEqual(p.baseM);
  expect(p.medianStartM).toBeLessThanOrEqual(p.capM);
  expect(p.summary.length).toBeGreaterThan(0);
}

describe('estimateReleaseProfile: blast', () => {
  it('uses the lead-azide defaults: 1.724 t (~3,800 lb) TNT-eq, ~600 m Church (1969) cap in calm neutral air', () => {
    const p = profile();
    expectWellFormed(p);
    const wLb = 4309 * 0.4 * 2.20462;
    expect(wLb).toBeGreaterThan(3790);
    expect(wLb).toBeLessThan(3810);
    const expected = 76 * Math.pow(wLb, 0.25);
    expect(p.capM).toBeCloseTo(expected, 6);
    expect(p.capM).toBeGreaterThan(580);
    expect(p.capM).toBeLessThan(610);
    expect(p.summary).toContain('1.72 t TNT-eq');
    expect(p.summary).toContain('3,800 lb');
  });

  it('gives a realistic ~400-600 m stabilised cap for the default in typical 4-8 m/s wind', () => {
    for (const windMs of [4, 5, 6, 8]) {
      const cap = profile({ windMs }).capM;
      expect(cap).toBeGreaterThan(400);
      expect(cap).toBeLessThan(600);
    }
  });

  it('scales with the fourth root of the TNT-equivalent yield', () => {
    const one = blastCapHeightM(1000, 1, 2, 'D', NaN);
    const sixteen = blastCapHeightM(16000, 1, 2, 'D', NaN);
    expect(sixteen / one).toBeCloseTo(2, 9);
  });

  it('splits mass 25 / 35 / 40 across stem, mid-stem and cap', () => {
    const p = profile();
    expect(p.tiers).toHaveLength(3);
    expect(p.tiers.map((t) => t.fraction)).toEqual([0.25, 0.35, 0.4].map((f) => expect.closeTo(f, 12)));
    expect(p.tiers[0].zM).toBeCloseTo(Math.max(15, p.capM * 0.2), 9);
    expect(p.tiers[1].zM).toBeCloseTo(p.capM * 0.55, 9);
    expect(p.medianStartM).toBeCloseTo(p.capM * 0.55, 9);
    expect(p.baseM).toBeCloseTo(Math.max(15, p.capM * 0.2), 9);
  });

  it('crosswind bends the cloud lower; light wind (<= 3 m/s) is undamped', () => {
    const calm = profile({ windMs: 1 }).capM;
    const three = profile({ windMs: 3 }).capM;
    const nine = profile({ windMs: 9 }).capM;
    expect(three).toBeCloseTo(calm, 9);
    expect(nine).toBeCloseTo(calm / Math.pow(3, 0.35), 6);
    expect(profile({ windMs: 15 }).capM).toBeLessThan(nine);
  });

  it('unstable air lifts the cloud, stable air holds it down (A > D > F)', () => {
    const caps = STABILITY_CLASSES.map((s) => profile({ stability: s }).capM);
    for (let i = 1; i < caps.length; i++) expect(caps[i]).toBeLessThan(caps[i - 1]);
    const d = profile({ stability: 'D' }).capM;
    expect(profile({ stability: 'A' }).capM).toBeCloseTo(d * 1.25, 6);
    expect(profile({ stability: 'F' }).capM).toBeCloseTo(d * 0.72, 6);
  });

  it('caps against max(1.15 x mixing depth, 300 m) and the [30, 1500] m bounds', () => {
    // 1,000 t TNT-eq would rise ~1,100 m; a shallow 100 m lid limits it to 300 m.
    expect(profile({ explosiveKg: 1e6, tntEquivalent: 1, mixingHeightM: 100 }).capM).toBeCloseTo(300, 9);
    // A deep 800 m lid limits it to 920 m.
    expect(profile({ explosiveKg: 1e6, tntEquivalent: 1, mixingHeightM: 800 }).capM).toBeCloseTo(920, 9);
    // Enormous yield with an unknown lid stops at the hard ceiling.
    expect(profile({ explosiveKg: 1e12, tntEquivalent: 1, mixingHeightM: NaN }).capM).toBe(BLAST_CAP_MAX_M);
    // Tiny charge in strong wind and stable air is floored.
    const tiny = profile({ explosiveKg: 0.01, windMs: 20, stability: 'F' });
    expect(tiny.capM).toBe(BLAST_CAP_MIN_M);
    expectWellFormed(tiny);
    expect(blastCapHeightM(0, 0.4, 2, 'D', 1000)).toBe(BLAST_CAP_MIN_M);
  });

  it('defaults to a 1 minute instantaneous release, overridable', () => {
    expect(profile().durationMin).toBe(1);
    expect(profile({ durationMin: 5 }).durationMin).toBe(5);
  });
});

describe('estimateReleaseProfile: fire', () => {
  const fire = (patch: Partial<ReleaseInput> = {}) =>
    profile({ mode: 'fire', releaseHeightM: 10, windMs: 5, mixingHeightM: NaN, ...patch });

  it('matches the Briggs neutral rise for the 20 MW default', () => {
    const fb = 8.9 * 20;
    const xf = 119 * Math.pow(fb, 2 / 5);
    const rise = (1.6 * Math.cbrt(fb) * Math.pow(xf, 2 / 3)) / 5;
    expect(briggsFireRiseM(20, 5, 'D')).toBeCloseTo(rise, 9);
    const p = fire();
    expectWellFormed(p);
    expect(p.capM).toBeCloseTo(10 + rise, 6);
    expect(p.tiers.map((t) => t.fraction)).toEqual([0.2, 0.3, 0.5].map((f) => expect.closeTo(f, 12)));
    // Cumulative 0.2, 0.5: the median lands exactly on the middle tier.
    expect(p.medianStartM).toBe(p.tiers[1].zM);
    expect(p.durationMin).toBe(60);
  });

  it('uses the small-flux x_f branch below F = 55', () => {
    const fb = 8.9 * 2;
    const xf = 49 * Math.pow(fb, 5 / 8);
    expect(briggsFireRiseM(2, 4, 'C')).toBeCloseTo((1.6 * Math.cbrt(fb) * Math.pow(xf, 2 / 3)) / 4, 9);
  });

  it('uses the stable-air formula for E and F, F rising least', () => {
    const fb = 8.9 * 20;
    const sF = (9.81 / 293) * 0.035;
    expect(briggsFireRiseM(20, 5, 'F')).toBeCloseTo(2.6 * Math.cbrt(fb / (5 * sF)), 9);
    expect(briggsFireRiseM(20, 5, 'F')).toBeLessThan(briggsFireRiseM(20, 5, 'E'));
    expect(briggsFireRiseM(20, 5, 'E')).toBeLessThan(briggsFireRiseM(20, 5, 'D'));
  });

  it('rises less in stronger wind and more for a hotter fire', () => {
    expect(fire({ windMs: 10 }).capM).toBeLessThan(fire({ windMs: 3 }).capM);
    expect(fire({ heatMw: 100 }).capM).toBeGreaterThan(fire({ heatMw: 5 }).capM);
  });

  it('is capped smoothly by the mixing depth and never drops below the release height', () => {
    const lid = 300;
    const capped = fire({ windMs: 1, mixingHeightM: lid }); // raw rise ~870 m
    expect(capped.capM).toBeLessThan(lid);
    expect(capped.capM).toBeGreaterThan(0.9 * lid);
    expectWellFormed(capped);
    // Well below the lid the soft cap barely bites.
    const low = fire({ windMs: 10, mixingHeightM: 3000 });
    const free = fire({ windMs: 10 });
    expect(low.capM).toBeLessThanOrEqual(free.capM);
    expect(low.capM).toBeGreaterThan(0.99 * free.capM);
    // A cold fire stays at the release height.
    const cold = fire({ heatMw: 0 });
    expect(cold.capM).toBe(10);
    expect(cold.baseM).toBe(10);
  });

  it('floors calm wind at 1 m/s so the rise stays finite', () => {
    expect(Number.isFinite(briggsFireRiseM(20, 0, 'D'))).toBe(true);
    expect(briggsFireRiseM(20, 0, 'D')).toBeCloseTo(briggsFireRiseM(20, 1, 'D'), 9);
  });
});

describe('estimateReleaseProfile: vent', () => {
  it('stays tight around the manual vent height with no hidden plume rise', () => {
    const p = profile({ mode: 'vent', releaseHeightM: 15, windMs: 1, stability: 'A', mixingHeightM: 2000 });
    expectWellFormed(p);
    expect(p.medianStartM).toBe(15);
    expect(p.baseM).toBeCloseTo(13, 9);
    expect(p.capM).toBeCloseTo(17, 9);
    expect(p.capM).toBeLessThan(30);
    expect(p.durationMin).toBe(30);
  });

  it('spreads +/- 10% for tall vents and clamps at the ground', () => {
    const tall = profile({ mode: 'vent', releaseHeightM: 200 });
    expect(tall.tiers.map((t) => t.zM)).toEqual([180, 200, 220]);
    const ground = profile({ mode: 'vent', releaseHeightM: 0 });
    expectWellFormed(ground);
    expect(ground.baseM).toBe(0);
    expect(ground.capM).toBe(2);
  });

  it('ignores wind, stability and the lid', () => {
    const a = profile({ mode: 'vent', releaseHeightM: 40, windMs: 0.5, stability: 'A', mixingHeightM: 50 });
    const b = profile({ mode: 'vent', releaseHeightM: 40, windMs: 15, stability: 'F', mixingHeightM: 3000 });
    expect(a.tiers).toEqual(b.tiers);
  });
});

describe('pasquillClass', () => {
  it('sunny calm afternoon is A; strong sun with brisk wind is C', () => {
    expect(pasquillClass(1, 800, 10)).toBe('A');
    expect(pasquillClass(2.5, 800, 10)).toBe('B');
    expect(pasquillClass(4, 650, 10)).toBe('B');
    expect(pasquillClass(5.5, 700, 10)).toBe('C');
    expect(pasquillClass(9, 700, 10)).toBe('C');
  });

  it('moderate and slight insolation follow the Turner table', () => {
    expect(pasquillClass(1, 400, 30)).toBe('B');
    expect(pasquillClass(4, 400, 30)).toBe('C');
    expect(pasquillClass(8, 400, 30)).toBe('D');
    expect(pasquillClass(1, 100, 90)).toBe('B');
    expect(pasquillClass(2.5, 100, 90)).toBe('C');
    expect(pasquillClass(5.5, 100, 90)).toBe('D');
  });

  it('gets more neutral as wind rises for every insolation level', () => {
    const rank = (c: string) => 'ABCDEF'.indexOf(c);
    for (const sw of [800, 400, 100]) {
      let prev = -1;
      for (const u of [0.5, 1.5, 2.5, 4, 5.5, 7, 12]) {
        const r = rank(pasquillClass(u, sw, 20));
        expect(r).toBeGreaterThanOrEqual(prev);
        prev = r;
      }
    }
  });

  it('overcast night is D; partly cloudy night is E or D', () => {
    expect(pasquillClass(1, 0, 95)).toBe('D');
    expect(pasquillClass(8, 0, 85)).toBe('D');
    expect(pasquillClass(2, 0, 60)).toBe('E');
    expect(pasquillClass(6, 5, 60)).toBe('D');
  });

  it('clear night: calm F, moderate E, brisk D', () => {
    expect(pasquillClass(1, 0, 0)).toBe('F');
    expect(pasquillClass(2.9, 10, 20)).toBe('F');
    expect(pasquillClass(3, 0, 20)).toBe('E');
    expect(pasquillClass(4.9, 0, 20)).toBe('E');
    expect(pasquillClass(5, 0, 20)).toBe('D');
    expect(pasquillClass(10, 0, 20)).toBe('D');
  });

  it('treats 20 W/m2 as night and 21 W/m2 as slight daytime insolation', () => {
    expect(pasquillClass(1, 20, 0)).toBe('F');
    expect(pasquillClass(1, 21, 0)).toBe('B');
  });

  it('falls back to D when radiation and cloud are both missing or the wind is NaN', () => {
    expect(pasquillClass(1, null, null)).toBe('D');
    expect(pasquillClass(1, NaN, NaN)).toBe('D');
    expect(pasquillClass(NaN, 800, 0)).toBe('D');
  });

  it('uses night rules when only cloud is known, and assumes partly cloudy at night when cloud is missing', () => {
    expect(pasquillClass(1, null, 10)).toBe('F');
    expect(pasquillClass(1, null, 90)).toBe('D');
    expect(pasquillClass(1, 0, null)).toBe('E');
    expect(pasquillClass(1, 800, null)).toBe('A');
  });
});

describe('sigmaYForClass / sigmaZForClass', () => {
  const xs = [0, 50, 100, 500, 1000, 5000, 20_000, 100_000];

  it('class D reproduces the existing dispersion curves', () => {
    for (const x of xs) {
      expect(sigmaYForClass(x, 'D')).toBeCloseTo(Math.sqrt(900 + ((0.08 * x) / Math.sqrt(1 + 0.0001 * x)) ** 2), 9);
      const raw = Math.sqrt(400 + ((0.06 * x) / Math.sqrt(1 + 0.0015 * x)) ** 2);
      expect(sigmaZForClass(x, 'D', 1e9)).toBeCloseTo(raw, 9);
      expect(sigmaZForClass(x, 'D', 1000)).toBeCloseTo(Math.min(raw, 450), 9);
    }
  });

  it('is monotonic in travel distance for every class', () => {
    for (const cls of STABILITY_CLASSES) {
      for (let i = 1; i < xs.length; i++) {
        expect(sigmaYForClass(xs[i], cls)).toBeGreaterThan(sigmaYForClass(xs[i - 1], cls));
        expect(sigmaZForClass(xs[i], cls, 1e9)).toBeGreaterThan(sigmaZForClass(xs[i - 1], cls, 1e9));
        expect(sigmaZForClass(xs[i], cls, 1500)).toBeGreaterThanOrEqual(sigmaZForClass(xs[i - 1], cls, 1500));
      }
    }
  });

  it('orders A widest through F tightest at any distance past the source', () => {
    for (const x of xs.slice(1)) {
      for (let i = 1; i < STABILITY_CLASSES.length; i++) {
        const wider = STABILITY_CLASSES[i - 1];
        const tighter = STABILITY_CLASSES[i];
        expect(sigmaYForClass(x, wider)).toBeGreaterThan(sigmaYForClass(x, tighter));
        expect(sigmaZForClass(x, wider, 1e9)).toBeGreaterThan(sigmaZForClass(x, tighter, 1e9));
      }
    }
    expect(sigmaYForClass(10_000, 'A')).toBeGreaterThan(sigmaYForClass(10_000, 'D'));
    expect(sigmaYForClass(10_000, 'D')).toBeGreaterThan(sigmaYForClass(10_000, 'F'));
  });

  it('starts at the initial source size and clamps bad distances to 0', () => {
    for (const cls of STABILITY_CLASSES) {
      expect(sigmaYForClass(0, cls)).toBe(30);
      expect(sigmaZForClass(0, cls, 1000)).toBe(20);
      expect(sigmaYForClass(-500, cls)).toBe(30);
      expect(sigmaYForClass(NaN, cls)).toBe(30);
    }
  });

  it('caps sigma-z at 0.45 x mixing depth, uncapped when the depth is unknown', () => {
    expect(sigmaZForClass(50_000, 'A', 800)).toBe(360);
    expect(sigmaZForClass(50_000, 'A', NaN)).toBeCloseTo(Math.sqrt(400 + (0.2 * 50_000) ** 2), 6);
    expect(sigmaZForClass(50_000, 'A', 0)).toBeGreaterThan(1000);
  });
});

describe('verticalAdvectionMs', () => {
  it('is zero at the ground and tapers linearly to full value at 1500 m', () => {
    expect(verticalAdvectionMs(0, 0.2)).toBe(0);
    expect(verticalAdvectionMs(750, 0.2)).toBeCloseTo(0.1, 12);
    expect(verticalAdvectionMs(1500, 0.2)).toBeCloseTo(0.2, 12);
    expect(verticalAdvectionMs(5000, 0.2)).toBeCloseTo(0.2, 12);
    expect(verticalAdvectionMs(300, -0.1)).toBeCloseTo(-0.02, 12);
    expect(verticalAdvectionMs(-50, 0.3)).toBe(0);
  });

  it('clamps runaway synoptic values to +/- 0.5 m/s', () => {
    expect(verticalAdvectionMs(3000, 5)).toBe(MAX_VERTICAL_MS);
    expect(verticalAdvectionMs(3000, -5)).toBe(-MAX_VERTICAL_MS);
    expect(verticalAdvectionMs(750, 5)).toBeCloseTo(0.25, 12);
  });

  it('treats missing data as still air', () => {
    expect(verticalAdvectionMs(1000, null)).toBe(0);
    expect(verticalAdvectionMs(1000, NaN)).toBe(0);
    expect(verticalAdvectionMs(NaN, 0.2)).toBe(0);
  });

  it('adds a terrain-forced term that acts at the ground and decays with height', () => {
    expect(verticalAdvectionMs(0, null, 0.1)).toBeCloseTo(0.1, 12);
    expect(verticalAdvectionMs(300, null, 0.1)).toBeCloseTo(0.1 * Math.exp(-1), 12);
    expect(verticalAdvectionMs(3000, null, 0.1)).toBeLessThan(0.0001);
    expect(verticalAdvectionMs(0, 0.3, 2)).toBe(MAX_VERTICAL_MS);
    expect(verticalAdvectionMs(1500, 0.5, 0.5)).toBe(MAX_VERTICAL_MS);
  });
});

describe('breathingZoneStats', () => {
  function snap(rows: [lat: number, lon: number, z: number, kg: number][]) {
    return {
      airLat: Float32Array.from(rows.map((r) => r[0])),
      airLon: Float32Array.from(rows.map((r) => r[1])),
      airZ: Float32Array.from(rows.map((r) => r[2])),
      airMassKg: Float64Array.from(rows.map((r) => r[3])),
      airCount: rows.length,
    };
  }

  it('matches a hand calculation and ignores particles above the 50 m slab', () => {
    // Cell 0.1 deg: lat index floor((40.83 + 90) / 0.1) = 1308 -> centre 40.85,
    // lon index floor((-91.28 + 180) / 0.1) = 887 -> centre -91.25.
    const s = snap([
      [40.83, -91.28, 10, 0.004],
      [40.84, -91.26, 50, 0.002], // on the slab top: counted
      [40.83, -91.28, 51, 5], // just above: ignored
      [40.83, -91.28, 400, 100], // aloft: ignored
      [41.5, -90.0, 20, 0.001], // a second, lighter cell
    ]);
    const stats = breathingZoneStats(s);
    const { mLat, mLon } = metresPerDegree(40.85);
    const areaM2 = 0.1 * mLat * 0.1 * mLon;
    const expected = (0.006 * 1e9) / (areaM2 * 50);
    // ~11.1 km x ~8.4 km x 50 m = ~4.7e9 m3; 6 g = 6e6 ug -> ~0.00128 ug/m3.
    expect(areaM2).toBeGreaterThan(9.3e7);
    expect(areaM2).toBeLessThan(9.4e7);
    expect(stats.peakUgM3).toBeCloseTo(expected, 6);
    expect(stats.peakUgM3).toBeGreaterThan(0.00127);
    expect(stats.peakUgM3).toBeLessThan(0.00129);
    expect(stats.peakAt!.lat).toBeCloseTo(40.85, 9);
    expect(stats.peakAt!.lon).toBeCloseTo(-91.25, 9);
    expect(stats.breathingMassKg).toBeCloseTo(0.007, 9);
    expect(stats.cellCount).toBe(2);
    expect(stats.slabHeightM).toBe(50);
    expect(stats.naaqsRatio).toBeCloseTo(expected / EPA_LEAD_NAAQS_UG_M3, 6);
    expect(EPA_LEAD_NAAQS_UG_M3).toBe(0.15);
  });

  it('honours custom cell size and slab depth', () => {
    const s = snap([[0.05, 0.05, 80, 1]]);
    expect(breathingZoneStats(s).peakUgM3).toBe(0);
    const stats = breathingZoneStats(s, 1, 100);
    const { mLat, mLon } = metresPerDegree(0.5);
    expect(stats.peakUgM3).toBeCloseTo(1e9 / (mLat * mLon * 100), 9);
    expect(stats.peakAt).toEqual({ lat: 0.5, lon: 0.5 });
    expect(stats.slabHeightM).toBe(100);
  });

  it('respects airCount and skips empty, negative or NaN mass', () => {
    const s = snap([
      [40, -90, 5, 0],
      [40, -90, 5, -1],
      [40, -90, 5, NaN],
      [40, -90, 5, 1], // beyond airCount
    ]);
    const stats = breathingZoneStats({ ...s, airCount: 3 });
    expect(stats).toEqual({
      peakUgM3: 0,
      peakAt: null,
      breathingMassKg: 0,
      slabHeightM: 50,
      cellCount: 0,
      naaqsRatio: 0,
    });
  });

  it('returns an empty result for an empty snapshot', () => {
    const stats = breathingZoneStats(snap([]));
    expect(stats.peakUgM3).toBe(0);
    expect(stats.peakAt).toBeNull();
    expect(stats.cellCount).toBe(0);
  });
});
