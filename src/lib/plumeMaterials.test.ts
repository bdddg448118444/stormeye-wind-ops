// Material / particulate screening profiles: data sanity and their effect on
// the particle physics (settling, footprint, wet washout, mass balance).
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PLUME_MATERIAL,
  isPlumeMaterialId,
  PLUME_MATERIAL_IDS,
  PLUME_MATERIALS,
  plumeMaterial,
} from './plumeMaterials';
import {
  GAS_DRY_DEPOSITION_MS,
  GAS_WET_SCAVENGING_PREFACTOR,
  gasWetScavengingRate,
  simulateDispersion,
  terminalVelocityMs,
  type DispersionOptions,
  type WindVec,
} from './dispersion';
import { buildPlumeStats, IAAAP_LEAD_KG } from './plume';
import { distanceM } from './geo';

const T0 = Date.UTC(2026, 10, 25, 15);
const SOURCE = { lat: 40.83, lon: -91.28 };
const east = (): WindVec => ({ u: 6, v: 0 });

function run(patch: Partial<DispersionOptions> = {}) {
  return simulateDispersion({
    source: SOURCE,
    startMs: T0,
    maxHours: 12,
    wind: east,
    leadMassKg: 1000,
    params: { airborneFraction: 1, releaseHeightM: 15, mix: 'mixed' },
    particlesPerBin: 150,
    mixingHeightM: 800,
    seed: 7,
    ...patch,
  });
}

/** Mass-weighted mean distance of the ground fallout from the source, km. */
function falloutKm(r: ReturnType<typeof run>): number {
  let m = 0;
  let d = 0;
  for (const e of r.deposition) {
    m += e.massKg;
    d += e.massKg * (distanceM(SOURCE, e) / 1000);
  }
  return m > 0 ? d / m : 0;
}

describe('PLUME_MATERIALS data', () => {
  it('defines the five profiles with lead as the confirmed default', () => {
    expect(PLUME_MATERIAL_IDS).toEqual(['pb', 'du', 'metals', 'energetics', 'gas']);
    expect(Object.keys(PLUME_MATERIALS).sort()).toEqual([...PLUME_MATERIAL_IDS].sort());
    expect(DEFAULT_PLUME_MATERIAL).toBe('pb');
    for (const id of PLUME_MATERIAL_IDS) {
      const m = PLUME_MATERIALS[id];
      expect(m.id).toBe(id);
      expect(m.defaultMassKg).toBeGreaterThan(0);
      expect(m.benchmarkUgM3).toBeGreaterThan(0);
      expect(m.note.length).toBeGreaterThan(20);
      expect(m.status).toBe(id === 'pb' ? 'confirmed' : 'hypothetical');
    }
  });

  it('matches the specified physical constants', () => {
    const { pb, du, metals, energetics, gas } = PLUME_MATERIALS;
    expect(pb).toMatchObject({ densityKgM3: 11340, settling: true, dryFactor: 1, wetFactor: 1, benchmarkUgM3: 0.15 });
    expect(pb.defaultMassKg).toBeCloseTo(IAAAP_LEAD_KG, 9);
    expect(pb.defaultMassKg).toBeCloseTo(3066, 0);
    expect(du).toMatchObject({ densityKgM3: 19100, settling: true, wetFactor: 1.1, defaultMassKg: 100, benchmarkUgM3: 0.1 });
    expect(metals).toMatchObject({ densityKgM3: 5500, defaultMassKg: 500, benchmarkUgM3: 0.5 });
    expect(energetics).toMatchObject({ densityKgM3: 1650, dryFactor: 0.8, wetFactor: 0.85, defaultMassKg: 1000, benchmarkUgM3: 35 });
    expect(gas).toMatchObject({ densityKgM3: 0, settling: false, dryFactor: 0.4, wetFactor: 2.2, benchmarkUgM3: 188 });
    expect(du.note).toMatch(/NOT confirmed/);
  });

  it('validates ids and falls back to lead', () => {
    expect(isPlumeMaterialId('du')).toBe(true);
    expect(isPlumeMaterialId('uranium')).toBe(false);
    expect(isPlumeMaterialId(undefined)).toBe(false);
    expect(plumeMaterial(undefined).id).toBe('pb');
    expect(plumeMaterial('bogus' as never).id).toBe('pb');
    expect(plumeMaterial('gas').id).toBe('gas');
  });
});

describe('material physics', () => {
  it('orders settling speed by density: DU > Pb > metals > energetics', () => {
    for (const d of [2, 6, 15, 40]) {
      const v = (id: keyof typeof PLUME_MATERIALS) => terminalVelocityMs(d, PLUME_MATERIALS[id].densityKgM3);
      expect(v('du')).toBeGreaterThan(v('pb'));
      expect(v('pb')).toBeGreaterThan(v('metals'));
      expect(v('metals')).toBeGreaterThan(v('energetics'));
    }
    // Lead's default density is the legacy settling speed.
    expect(terminalVelocityMs(15, PLUME_MATERIALS.pb.densityKgM3)).toBe(terminalVelocityMs(15));
  });

  it('keeps lead (explicit or omitted) bit-for-bit identical to the legacy model', () => {
    const legacy = run();
    const pb = run({ params: { airborneFraction: 1, releaseHeightM: 15, mix: 'mixed', material: 'pb' } });
    expect(pb.snapshots[12].centroid).toEqual(legacy.snapshots[12].centroid);
    expect(pb.snapshots[12].depositedKg).toBe(legacy.snapshots[12].depositedKg);
    expect(pb.deposition.length).toBe(legacy.deposition.length);
  });

  it('drops dense DU out faster and closer than lead; energetics stay aloft and travel farther', () => {
    const p = (material: 'pb' | 'du' | 'energetics') => ({ airborneFraction: 1, releaseHeightM: 15, mix: 'mixed' as const, material });
    const pb = run({ params: p('pb') });
    const du = run({ params: p('du') });
    const en = run({ params: p('energetics') });
    expect(du.snapshots[3].depositedKg).toBeGreaterThan(pb.snapshots[3].depositedKg);
    expect(en.snapshots[3].depositedKg).toBeLessThan(pb.snapshots[3].depositedKg);
    expect(en.snapshots[12].airborneKg).toBeGreaterThan(pb.snapshots[12].airborneKg);
    expect(falloutKm(du)).toBeLessThan(falloutKm(pb));
  });

  it('never settles a gas, and rain scrubs it much harder than lead', () => {
    const gasParams = { airborneFraction: 1, releaseHeightM: 15, mix: 'mixed' as const, material: 'gas' as const };
    const pbParams = { ...gasParams, material: 'pb' as const };
    // Released well above the ground in a dead calm with no turbulence driver: only settling could remove it.
    const calm = (): WindVec => ({ u: 0, v: 0 });
    const gasAloft = run({ wind: calm, params: { ...gasParams, releaseHeightM: 3000 }, mixingHeightM: 100, maxHours: 3 });
    const pbAloft = run({ wind: calm, params: { ...pbParams, releaseHeightM: 3000 }, mixingHeightM: 100, maxHours: 3 });
    expect(gasAloft.snapshots[3].depositedKg).toBe(0);
    expect(pbAloft.snapshots[3].depositedKg).toBeGreaterThan(0);
    expect(Math.min(...gasAloft.snapshots[3].airZ)).toBeGreaterThan(2500);

    const gasWet = run({ params: gasParams, precipMmHAt: () => 2 });
    const pbWet = run({ params: pbParams, precipMmHAt: () => 2 });
    expect(gasWet.snapshots[12].wetDepositedKg).toBeGreaterThan(pbWet.snapshots[12].wetDepositedKg * 1.5);
  });

  describe('reflective ground: turbulence never slams mass into the surface', () => {
    // Typical 7 m/s wind, 1 km mixed layer, full PBL turbulence for 24 h.
    const order = ['du', 'pb', 'metals', 'energetics', 'gas'] as const;
    const windy = (): WindVec => ({ u: 7, v: 0 });
    const day = (material: (typeof order)[number], patch: Partial<DispersionOptions> = {}) =>
      run({
        wind: windy,
        maxHours: 24,
        mixingHeightM: 1000,
        params: { airborneFraction: 1, releaseHeightM: 15, mix: 'mixed', material },
        ...patch,
      });
    const dry = Object.fromEntries(order.map((m) => [m, day(m)])) as Record<(typeof order)[number], ReturnType<typeof run>>;

    it('separates fallout strictly by density (DU > Pb > metals > RDX/soot > gas)', () => {
      for (let k = 0; k + 1 < order.length; k++) {
        const heavy = dry[order[k]];
        const light = dry[order[k + 1]];
        expect(heavy.snapshots[1].depositedKg).toBeGreaterThan(light.snapshots[1].depositedKg);
        expect(heavy.snapshots[12].airborneKg).toBeLessThan(light.snapshots[12].airborneKg);
        expect(heavy.snapshots[24].airborneKg).toBeLessThan(light.snapshots[24].airborneKg);
      }
      // Denser dust lands closer to IAAAP.
      for (let k = 0; k + 2 < order.length; k++) expect(falloutKm(dry[order[k]])).toBeLessThan(falloutKm(dry[order[k + 1]]));
    });

    it('leaves a gas almost entirely airborne in dry air (only slow uniform dry deposition)', () => {
      const gas = dry.gas;
      const expected24h = 1 - Math.exp((-GAS_DRY_DEPOSITION_MS * PLUME_MATERIALS.gas.dryFactor * 86_400) / 1000);
      expect(gas.snapshots[1].depositedKg / gas.initialAirborneKg).toBeLessThan(0.005);
      // Every gas parcel shares the same 0.0004 m/s dry-deposition velocity (~3.4% over 24 h in a 1 km PBL).
      expect(Math.abs(gas.snapshots[24].depositedKg / gas.initialAirborneKg - expected24h)).toBeLessThan(0.015);
      expect(gas.snapshots[24].airborneKg / gas.initialAirborneKg).toBeGreaterThan(0.95);
      // Lead, by contrast, still drops its coarse bins near the source.
      expect(dry.pb.snapshots[24].depositedKg / dry.pb.initialAirborneKg).toBeGreaterThan(0.4);
    });

    it('treats gas uniformly with zero particle diameter and identical physics across size mixes', () => {
      expect(gasWetScavengingRate(0)).toBe(0);
      expect(gasWetScavengingRate(1, 0, 2.2)).toBeCloseTo(GAS_WET_SCAVENGING_PREFACTOR * 2.2, 12);
      expect(gasWetScavengingRate(2, 2, 2.2)).toBeCloseTo(GAS_WET_SCAVENGING_PREFACTOR * Math.pow(5, 0.75) * 2.2, 12);

      const fine = run({
        params: { airborneFraction: 1, releaseHeightM: 15, mix: 'fine', material: 'gas' },
        precipMmHAt: (_la, lo) => (lo > -90.8 ? 1.5 : 0),
      });
      const mixed = run({
        params: { airborneFraction: 1, releaseHeightM: 15, mix: 'mixed', material: 'gas' },
        precipMmHAt: (_la, lo) => (lo > -90.8 ? 1.5 : 0),
      });
      const coarse = run({
        params: { airborneFraction: 1, releaseHeightM: 15, mix: 'coarse', material: 'gas' },
        precipMmHAt: (_la, lo) => (lo > -90.8 ? 1.5 : 0),
      });
      expect(Array.from(fine.snapshots[12].airLat)).toEqual(Array.from(mixed.snapshots[12].airLat));
      expect(Array.from(coarse.snapshots[12].airLat)).toEqual(Array.from(mixed.snapshots[12].airLat));
      expect(fine.snapshots[12].depositedKg).toBeCloseTo(mixed.snapshots[12].depositedKg, 9);
      expect(coarse.snapshots[12].depositedKg).toBeCloseTo(mixed.snapshots[12].depositedKg, 9);
      expect(fine.snapshots[12].wetDepositedKg).toBeCloseTo(mixed.snapshots[12].wetDepositedKg, 9);
      expect(Array.from(mixed.snapshots[0].airSizeUm).every((d) => d === 0)).toBe(true);
      expect(mixed.deposition.every((e) => e.sizeUm === 0)).toBe(true);
    });

    it('washes a gas out mainly in rain', () => {
      const storm = day('gas', { precipMmHAt: (_la, _lo, t) => (t > T0 + 6 * 3_600_000 && t < T0 + 18 * 3_600_000 ? 3 : 0) });
      const s = storm.snapshots[24];
      expect(s.depositedKg / storm.initialAirborneKg).toBeGreaterThan(0.9);
      expect(s.wetDepositedKg / s.depositedKg).toBeGreaterThan(0.95);
      expect(s.airborneKg + s.depositedKg).toBeCloseTo(storm.initialAirborneKg, 6);
    });

    it('keeps every particle at or above the ground while airborne', () => {
      for (const id of order) for (const snap of dry[id].snapshots) for (let k = 0; k < snap.airCount; k++) expect(snap.airZ[k]).toBeGreaterThan(0);
    });
  });

  it('keeps the mass balance exact for every material, rain and snow included', () => {
    for (const material of PLUME_MATERIAL_IDS) {
      const r = run({
        params: { airborneFraction: 0.8, releaseHeightM: 15, mix: 'mixed', material },
        precipMmHAt: (_la, lo) => (lo > -90.5 ? 2 : 0),
        snowfallCmHAt: () => 1,
      });
      for (const s of r.snapshots) {
        expect(s.airborneKg + s.depositedKg).toBeCloseTo(r.initialAirborneKg, 6);
        expect(s.lostKg).toBeCloseTo(0, 6);
        expect(s.snowDepositedKg).toBeLessThanOrEqual(s.wetDepositedKg + 1e-9);
      }
    }
  });

  it('reports the material benchmark and label in the HUD stats', () => {
    const du = run({ leadMassKg: PLUME_MATERIALS.du.defaultMassKg, params: { airborneFraction: 1, releaseHeightM: 15, mix: 'mixed', material: 'du' } });
    const st = buildPlumeStats(du, 1);
    expect(st.material).toBe('du');
    expect(st.materialShort).toBe('DU');
    expect(st.materialHypothetical).toBe(true);
    expect(st.totalLeadKg).toBe(100);
    expect(st.benchmarkUgM3).toBe(0.1);
    expect(st.breathingBenchmarkRatio).toBeCloseTo(st.breathingPeakUgM3 / 0.1, 9);
    const pb = buildPlumeStats(run(), 1);
    expect(pb.material).toBe('pb');
    expect(pb.materialHypothetical).toBe(false);
    expect(pb.breathingBenchmarkRatio).toBeCloseTo(pb.breathingNaaqsRatio, 9);
  });
});

