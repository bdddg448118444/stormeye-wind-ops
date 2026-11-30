import { describe, expect, it } from 'vitest';
import {
  MAX_ASOS_BIAS_MS,
  US_STATE_CENTERS,
  asosAltitudeWeight,
  asosConfidence,
  asosNetworksNear,
  asosTimeWeight,
  blendAsosCorrection,
  computeAsosWindBias,
  iemAsosUrl,
  parseIemAsosCurrents,
  type AsosWindObs,
} from './asosWinds';
import { destination } from './geo';
import { KT_TO_MPH, KT_TO_MS, MS_TO_MPH, windToUV } from './wind';

const HOUR = 3_600_000;
const NOW = Date.parse('2026-11-26T04:30:00Z');

// Row shape copied from the live IEM currents.json feed.
function row(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    station: 'CNC',
    name: 'CHARITON',
    state: 'IA',
    network: 'IA_ASOS',
    utc_valid: '2026-11-26T04:15:00Z',
    sknt: 6,
    drct: 10,
    gust: null,
    lon: -93.3607,
    lat: 41.0184,
    ...over,
  };
}

function obs(over: Partial<AsosWindObs> & { lat: number; lon: number; u: number; v: number }): AsosWindObs {
  const speedMs = Math.hypot(over.u, over.v);
  return {
    station: 'XXX',
    name: 'TEST',
    state: 'IA',
    speedKt: speedMs / KT_TO_MS,
    speedMs,
    speedMph: speedMs * MS_TO_MPH,
    fromDeg: 0,
    gustKt: null,
    validMs: NOW - 10 * 60_000,
    ...over,
  };
}

describe('US_STATE_CENTERS', () => {
  it('covers the 48 contiguous states plus DC with plausible CONUS coordinates', () => {
    const codes = Object.keys(US_STATE_CENTERS);
    expect(codes).toHaveLength(49);
    expect(codes).toContain('DC');
    expect(codes).not.toContain('AK');
    expect(codes).not.toContain('HI');
    for (const c of codes) {
      const p = US_STATE_CENTERS[c];
      expect(p.lat).toBeGreaterThan(24);
      expect(p.lat).toBeLessThan(50);
      expect(p.lon).toBeGreaterThan(-125);
      expect(p.lon).toBeLessThan(-66);
    }
  });
});

describe('asosNetworksNear', () => {
  it('picks Iowa and Missouri for a plume from SE Iowa into Missouri', () => {
    const nets = asosNetworksNear([
      { lat: 40.8, lon: -91.2 }, // Middletown IA (IAAAP)
      { lat: 39.5, lon: -92.0 }, // north-central Missouri
    ]);
    expect(nets).toContain('IA_ASOS');
    expect(nets).toContain('MO_ASOS');
    expect(nets.length).toBeLessThanOrEqual(5);
    expect(nets.every((n) => /^[A-Z]{2}_ASOS$/.test(n))).toBe(true);
    expect(new Set(nets).size).toBe(nets.length);
  });

  it('ranks the nearest state first and respects maxNetworks', () => {
    const pts = [{ lat: 42.0, lon: -93.5 }];
    expect(asosNetworksNear(pts)[0]).toBe('IA_ASOS');
    expect(asosNetworksNear(pts, 450, 2)).toHaveLength(2);
    expect(asosNetworksNear(pts, 450, 1)).toEqual(['IA_ASOS']);
    expect(asosNetworksNear(pts, 450, 0)).toEqual([]);
    // A long plume still never exceeds the cap.
    const long = Array.from({ length: 30 }, (_, i) => ({ lat: 41, lon: -100 + i }));
    expect(asosNetworksNear(long, 600, 5)).toHaveLength(5);
  });

  it('always includes the point’s own nearest state even with a tiny radius', () => {
    // Radius too small to reach any centre, but the point's own nearest state is kept.
    expect(asosNetworksNear([{ lat: 41.6, lon: -93.6 }], 1)).toEqual(['IA_ASOS']);
  });

  it('returns nothing for empty, invalid or far-offshore points', () => {
    expect(asosNetworksNear([])).toEqual([]);
    expect(asosNetworksNear([{ lat: NaN, lon: -93 }])).toEqual([]);
    expect(asosNetworksNear([{ lat: 30, lon: -40 }])).toEqual([]); // mid-Atlantic
  });

  it('builds the IEM currents URL', () => {
    expect(iemAsosUrl('IA_ASOS')).toBe(
      'https://mesonet.agron.iastate.edu/api/1/currents.json?network=IA_ASOS',
    );
    expect(iemAsosUrl('A&B')).toBe('https://mesonet.agron.iastate.edu/api/1/currents.json?network=A%26B');
  });
});

describe('parseIemAsosCurrents', () => {
  it('parses a valid row with units and exact windToUV signs', () => {
    const [o] = parseIemAsosCurrents({ data: [row()] }, NOW);
    expect(o.station).toBe('CNC');
    expect(o.name).toBe('CHARITON');
    expect(o.state).toBe('IA');
    expect(o.lat).toBe(41.0184);
    expect(o.lon).toBe(-93.3607);
    expect(o.speedKt).toBe(6);
    expect(o.speedMs).toBeCloseTo(6 * KT_TO_MS, 10);
    expect(o.speedMph).toBeCloseTo(6 * KT_TO_MPH, 10);
    expect(o.fromDeg).toBe(10);
    expect(o.gustKt).toBeNull();
    expect(o.validMs).toBe(Date.parse('2026-11-26T04:15:00Z'));
    const uv = windToUV(6 * KT_TO_MS, 10);
    expect(o.u).toBe(uv.u);
    expect(o.v).toBe(uv.v);
    // From the north-northeast: air moves south (v < 0) and slightly west (u < 0).
    expect(o.u).toBeLessThan(0);
    expect(o.v).toBeLessThan(0);
  });

  it('gets the westerly sign right (from 270 pushes air east)', () => {
    const [o] = parseIemAsosCurrents({ data: [row({ drct: 270, sknt: 10 })] }, NOW);
    expect(o.u).toBeCloseTo(10 * KT_TO_MS, 9);
    expect(o.v).toBeCloseTo(0, 9);
  });

  it('keeps calm winds (sknt = 0) as zero vectors', () => {
    const out = parseIemAsosCurrents({ data: [row({ sknt: 0, drct: 0 }), row({ station: 'B', sknt: 0, drct: 220 })] }, NOW);
    expect(out).toHaveLength(2);
    for (const o of out) {
      expect(o.u).toBe(0);
      expect(o.v).toBe(0);
      expect(o.speedMs).toBe(0);
      expect(o.fromDeg).toBe(0);
    }
  });

  it('rejects variable/missing direction (drct = 0 with wind)', () => {
    expect(parseIemAsosCurrents({ data: [row({ drct: 0, sknt: 5 })] }, NOW)).toEqual([]);
  });

  it('accepts drct = 360 as a north wind', () => {
    const [o] = parseIemAsosCurrents({ data: [row({ drct: 360, sknt: 8 })] }, NOW);
    expect(o.fromDeg).toBe(0);
    expect(o.u).toBeCloseTo(0, 9);
    expect(o.v).toBeCloseTo(-8 * KT_TO_MS, 9);
  });

  it('drops stale rows only when nowMs is given', () => {
    const stale = row({ utc_valid: '2026-11-26T01:00:00Z' }); // 3.5 h old
    expect(parseIemAsosCurrents({ data: [stale] }, NOW)).toEqual([]);
    expect(parseIemAsosCurrents({ data: [stale] }, NOW, 4 * HOUR)).toHaveLength(1);
    expect(parseIemAsosCurrents({ data: [stale] })).toHaveLength(1);
    // Far-future stamps are clock errors.
    expect(parseIemAsosCurrents({ data: [row({ utc_valid: '2026-11-26T08:00:00Z' })] }, NOW)).toEqual([]);
  });

  it('rejects malformed rows and keeps gusts', () => {
    const out = parseIemAsosCurrents(
      {
        data: [
          row({ lat: null }),
          row({ lon: 'x' }),
          row({ drct: null }),
          row({ drct: -5 }),
          row({ drct: 361 }),
          row({ sknt: -1 }),
          row({ sknt: 151 }),
          row({ sknt: null }),
          row({ utc_valid: 'garbage' }),
          row({ utc_valid: null }),
          row({ station: '' }),
          null,
          'nope',
          row({ station: 'GST', gust: 22 }),
        ],
      },
      NOW,
    );
    expect(out.map((o) => o.station)).toEqual(['GST']);
    expect(out[0].gustKt).toBe(22);
  });

  it('returns [] for non-object or missing data', () => {
    expect(parseIemAsosCurrents(null)).toEqual([]);
    expect(parseIemAsosCurrents('x')).toEqual([]);
    expect(parseIemAsosCurrents({})).toEqual([]);
    expect(parseIemAsosCurrents({ data: {} })).toEqual([]);
  });
});

describe('computeAsosWindBias', () => {
  const target = { lat: 40.8, lon: -91.2 };

  it('computes the exact inverse-distance weighted vector bias', () => {
    const a = destination(target, 0, 10_000); // 10 km -> weight 1/25
    const b = destination(target, 90, 100_000); // 100 km -> weight 1/100
    const stations = [
      obs({ station: 'B', ...b, u: 2, v: 1 }),
      obs({ station: 'A', ...a, u: 4, v: -2 }),
    ];
    const model = () => ({ u: 1, v: 0 });
    const r = computeAsosWindBias(stations, target, model);
    const wA = 1 / 25;
    const wB = 1 / 100;
    const expU = (wA * 3 + wB * 1) / (wA + wB);
    const expV = (wA * -2 + wB * 1) / (wA + wB);
    expect(r.stationCount).toBe(2);
    expect(r.biasU).toBeCloseTo(expU, 9);
    expect(r.biasV).toBeCloseTo(expV, 9);
    expect(r.biasMph).toBeCloseTo(Math.hypot(expU, expV) * MS_TO_MPH, 9);
    expect(r.capped).toBe(false);
    // Model is a pure westerly (from 270) at 1 m/s.
    expect(r.modelSpeedMph).toBeCloseTo(MS_TO_MPH, 9);
    expect(r.modelFromDeg).toBeCloseTo(270, 9);
    // Samples are closest first.
    expect(r.samples.map((s) => s.station)).toEqual(['A', 'B']);
    expect(r.samples[0].distKm).toBeCloseTo(10, 3);
  });

  it('passes station position and observation time to the model', () => {
    const calls: [number, number, number][] = [];
    const s = obs({ station: 'A', lat: 40.9, lon: -91.3, u: 1, v: 1, validMs: NOW - HOUR });
    computeAsosWindBias([s], target, (lat, lon, t) => {
      calls.push([lat, lon, t]);
      return { u: 0, v: 0 };
    });
    expect(calls).toEqual([[40.9, -91.3, NOW - HOUR]]);
  });

  it('caps the bias vector at 6 m/s while keeping its direction', () => {
    const p = destination(target, 45, 20_000);
    const r = computeAsosWindBias(
      [obs({ ...p, u: 30, v: 40 }), obs({ ...p, u: 30, v: 40 })],
      target,
      () => ({ u: 0, v: 0 }),
    );
    expect(Math.hypot(r.biasU, r.biasV)).toBeCloseTo(MAX_ASOS_BIAS_MS, 9);
    expect(r.biasU).toBeCloseTo(3.6, 9);
    expect(r.biasV).toBeCloseTo(4.8, 9);
    expect(r.capped).toBe(true);
    // Observed mean is not capped.
    expect(r.obsSpeedMph).toBeCloseTo(50 * MS_TO_MPH, 9);
  });

  it('ignores stations outside the radius or without a model value', () => {
    const near = destination(target, 180, 50_000); // lat ~40.35
    const mid = destination(target, 180, 150_000); // lat ~39.45, inside 180 km
    const far = destination(target, 180, 400_000); // outside 180 km
    const r = computeAsosWindBias(
      [
        obs({ station: 'FAR', ...far, u: 9, v: 9 }),
        obs({ station: 'NOMODEL', ...mid, u: 9, v: 9 }),
        obs({ station: 'OK', ...near, u: 2, v: 0 }),
      ],
      target,
      (lat) => (lat > 40 ? { u: 1, v: 0 } : null),
    );
    expect(r.stationCount).toBe(1);
    expect(r.samples.map((s) => s.station)).toEqual(['OK']);
    expect(r.biasU).toBeCloseTo(1, 12);
    expect(r.biasV).toBeCloseTo(0, 12);
  });

  it('returns a zero summary with no stations', () => {
    const r = computeAsosWindBias([], target, () => ({ u: 1, v: 1 }));
    expect(r).toMatchObject({ biasU: 0, biasV: 0, biasMph: 0, stationCount: 0, samples: [] });
    const r2 = computeAsosWindBias([obs({ lat: 40.8, lon: -91.2, u: 1, v: 0 })], target, () => null);
    expect(r2.stationCount).toBe(0);
    expect(r2.biasU).toBe(0);
  });

  it('keeps at most 3 samples', () => {
    const list = Array.from({ length: 6 }, (_, i) =>
      obs({ station: `S${i}`, ...destination(target, i * 60, (i + 1) * 10_000), u: 1, v: 0 }),
    );
    const r = computeAsosWindBias(list, target, () => ({ u: 0, v: 0 }));
    expect(r.stationCount).toBe(6);
    expect(r.samples.map((s) => s.station)).toEqual(['S0', 'S1', 'S2']);
  });
});

describe('blendAsosCorrection', () => {
  const base = { u: 5, v: -1 };
  const bias = { biasU: 2, biasV: -1, stationCount: 5 };

  it('requires at least 2 stations', () => {
    expect(blendAsosCorrection(base, { ...bias, stationCount: 1 }, 10, NOW, NOW)).toEqual(base);
    expect(blendAsosCorrection(base, { ...bias, stationCount: 0 }, 10, NOW, NOW)).toEqual(base);
    const two = blendAsosCorrection(base, { ...bias, stationCount: 2 }, 10, NOW, NOW);
    const w = 0.65 * (2 / 5);
    expect(two.u).toBeCloseTo(5 + w * 2, 12);
    expect(two.v).toBeCloseTo(-1 - w * 1, 12);
  });

  it('applies the full bounded weight near the surface at the observation time', () => {
    const r = blendAsosCorrection(base, bias, 10, NOW - HOUR, NOW);
    expect(r.u).toBeCloseTo(5 + 0.65 * 2, 12);
    expect(r.v).toBeCloseTo(-1 - 0.65, 12);
    // Confidence saturates at 5 stations.
    expect(blendAsosCorrection(base, { ...bias, stationCount: 40 }, 10, NOW, NOW)).toEqual(r);
  });

  it('has no effect at or above 800 m and tapers linearly in between', () => {
    expect(blendAsosCorrection(base, bias, 800, NOW, NOW)).toEqual(base);
    expect(blendAsosCorrection(base, bias, 3000, NOW, NOW)).toEqual(base);
    const mid = blendAsosCorrection(base, bias, 425, NOW, NOW); // halfway 50..800
    expect(mid.u).toBeCloseTo(5 + 0.65 * 0.5 * 2, 12);
    expect(asosAltitudeWeight(50)).toBe(1);
    expect(asosAltitudeWeight(0)).toBe(1);
    expect(asosAltitudeWeight(425)).toBeCloseTo(0.5, 12);
    expect(asosAltitudeWeight(NaN)).toBe(0);
  });

  it('decays smoothly into the future and the distant past', () => {
    expect(asosTimeWeight(NOW, NOW)).toBe(1);
    expect(asosTimeWeight(NOW - 6 * HOUR, NOW)).toBe(1);
    expect(asosTimeWeight(NOW + 4 * HOUR, NOW)).toBeCloseTo(Math.exp(-1), 12);
    expect(asosTimeWeight(NOW - 10 * HOUR, NOW)).toBeCloseTo(Math.exp(-1), 12);
    const far = blendAsosCorrection(base, bias, 10, NOW + 72 * HOUR, NOW);
    expect(Math.abs(far.u - base.u)).toBeLessThan(1e-7);
    expect(Math.abs(far.v - base.v)).toBeLessThan(1e-7);
    const soon = blendAsosCorrection(base, bias, 10, NOW + 2 * HOUR, NOW);
    expect(soon.u - base.u).toBeCloseTo(0.65 * 2 * Math.exp(-0.5), 12);
  });

  it('re-caps an oversized bias and ignores non-finite input', () => {
    const r = blendAsosCorrection({ u: 0, v: 0 }, { biasU: 30, biasV: 40, stationCount: 5 }, 0, NOW, NOW);
    expect(Math.hypot(r.u, r.v)).toBeCloseTo(0.65 * MAX_ASOS_BIAS_MS, 12);
    expect(blendAsosCorrection(base, { biasU: NaN, biasV: 0, stationCount: 5 }, 0, NOW, NOW)).toEqual(base);
  });

  it('returns a new object and never mutates the base wind', () => {
    const b = { u: 1, v: 2 };
    const r = blendAsosCorrection(b, bias, 5000, NOW, NOW);
    expect(r).not.toBe(b);
    expect(b).toEqual({ u: 1, v: 2 });
  });

  it('confidence helper matches 0.65 * min(1, n / 5)', () => {
    expect(asosConfidence(1)).toBe(0);
    expect(asosConfidence(3)).toBeCloseTo(0.39, 12);
    expect(asosConfidence(5)).toBeCloseTo(0.65, 12);
    expect(asosConfidence(9)).toBeCloseTo(0.65, 12);
  });
});
