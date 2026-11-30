// Accuracy-pass regressions for observation anchoring: alert category filter,
// tightened onset window, and same-kind weight sharing.
import { describe, expect, it } from 'vitest';
import {
  ALERT_GRACE_H,
  ALERT_WEIGHT,
  RADAR_MAX_KM,
  RADAR_WEIGHT,
  alertAnchorInputs,
  buildCorrectionPlan,
  shareKindWeight,
  type ObsAnchor,
} from './correction';
import { simulateDispersion } from './dispersion';
import type { TrackPoint } from './trajectory';

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 10, 24, 12);

function eastTrack(hours = 48): TrackPoint[] {
  return Array.from({ length: hours + 1 }, (_, i) => ({
    lat: 40,
    lon: -100 + i * 0.1,
    t: T0 + i * HOUR,
    leadH: i,
    u: 10,
    v: 0,
    speedMs: 10,
    headingDeg: 90,
    extrapolated: false,
  }));
}
const track = eastTrack();
const NOW = T0 + 12 * HOUR;
const near = { lat: 40.3, lon: -99.2 };

describe('alert anchor filter', () => {
  it('keeps only air-quality / hazmat cells', () => {
    const cells = [
      { id: 'a', event: 'Air Quality Alert', category: 'air', lat: 40, lon: -99, onsetMs: T0 },
      { id: 't', event: 'Tornado Warning', category: 'tornado', lat: 40, lon: -99, onsetMs: T0 },
      { id: 's', event: 'Severe Thunderstorm Warning', category: 'severe', lat: 40, lon: -99, onsetMs: T0 },
      { id: 'm', event: 'Special Marine Warning', category: 'marine', lat: 40, lon: -99, onsetMs: T0 },
      { id: 'n', event: 'Hazardous Materials Warning', category: 'air', lat: 40, lon: -99, onsetMs: null },
    ];
    expect(alertAnchorInputs(cells)).toEqual([{ id: 'a', event: 'Air Quality Alert', at: { lat: 40, lon: -99 }, onsetMs: T0 }]);
  });
});

describe('alert onset window', () => {
  const plan = (onsetMs: number) =>
    buildCorrectionPlan({ track, startMs: T0, nowMs: NOW, alerts: [{ id: 'X', event: 'Hazmat', at: near, onsetMs }] });

  it('rejects an alert issued long before the release', () => {
    expect(plan(T0 - 3 * HOUR).anchors).toHaveLength(0);
    expect(plan(T0 - 20 * HOUR).anchors).toHaveLength(0);
  });

  it('accepts a small grace before release and anchors it at the release', () => {
    const p = plan(T0 - (ALERT_GRACE_H - 1) * HOUR);
    expect(p.anchors).toHaveLength(1);
    expect(p.anchors[0].timeMs).toBe(T0);
  });

  it('rejects future onsets and accepts onsets up to now', () => {
    expect(plan(NOW + HOUR).anchors).toHaveLength(0);
    expect(plan(NOW + 60_000).anchors).toHaveLength(0);
    expect(plan(NOW).anchors).toHaveLength(1);
    expect(plan(NOW - HOUR).anchors[0].weight).toBe(ALERT_WEIGHT);
  });
});

describe('same-kind weight sharing', () => {
  it('keeps a lone anchor at full weight', () => {
    const p = buildCorrectionPlan({
      track,
      startMs: T0,
      nowMs: NOW,
      radar: [{ timeMs: T0 + 6 * HOUR, shiftKm: 20, shiftBearing: 90, hasEcho: true }],
      alerts: [{ id: 'X', event: 'Hazmat', at: near, onsetMs: T0 + 4 * HOUR }],
    });
    expect(p.anchors.find((a) => a.kind === 'radar')!.weight).toBe(RADAR_WEIGHT);
    expect(p.anchors.find((a) => a.kind === 'alert')!.weight).toBe(ALERT_WEIGHT);
    expect(p.anchors.map((a) => a.group)).toEqual(['alert', 'radar']);
  });

  it('splits one kind so k agreeing anchors pull exactly like one', () => {
    const p = buildCorrectionPlan({
      track,
      startMs: T0,
      nowMs: NOW,
      radar: [
        { timeMs: T0 + 4 * HOUR, shiftKm: 20, shiftBearing: 90, hasEcho: true },
        { timeMs: T0 + 6 * HOUR, shiftKm: 20, shiftBearing: 90, hasEcho: true },
        { timeMs: T0 + 8 * HOUR, shiftKm: 20, shiftBearing: 90, hasEcho: true },
      ],
    });
    expect(p.anchors).toHaveLength(3);
    const w = p.anchors[0].weight;
    expect(p.anchors.every((a) => a.weight === w && a.maxKm === RADAR_MAX_KM)).toBe(true);
    expect(1 - Math.pow(1 - w, 3)).toBeCloseTo(RADAR_WEIGHT, 12);
  });

  it('does not touch the weight of other kinds', () => {
    const anchors = [
      { kind: 'radar', weight: 0.5 },
      { kind: 'radar', weight: 0.5 },
      { kind: 'alert', weight: 0.35 },
    ] as ObsAnchor[];
    shareKindWeight(anchors);
    expect(anchors[0].weight).toBeCloseTo(1 - Math.SQRT1_2, 12);
    expect(anchors[2].weight).toBe(0.35);
  });

  it('two stacked radar anchors move the plume no further than one would', () => {
    const opts = {
      source: { lat: 40, lon: -100 },
      startMs: T0,
      maxHours: 8,
      wind: () => ({ u: 5, v: 0 }),
      leadMassKg: 1000,
      params: { airborneFraction: 1, releaseHeightM: 15, mix: 'fine' as const },
      particlesPerBin: 80,
      seed: 3,
    };
    const base = simulateDispersion(opts);
    const radar = (h: number) => ({ timeMs: T0 + h * HOUR, shiftKm: 40, shiftBearing: 0, hasEcho: true });
    const one = buildCorrectionPlan({ track: base.track, startMs: T0, nowMs: T0 + 8 * HOUR, radar: [radar(4)] });
    const two = buildCorrectionPlan({ track: base.track, startMs: T0, nowMs: T0 + 8 * HOUR, radar: [radar(3), radar(4)] });
    const shiftOf = (anchors: ObsAnchor[]) => {
      const r = simulateDispersion({ ...opts, anchors });
      return r.anchorsApplied.reduce((s, a) => s + a.km, 0);
    };
    const single = shiftOf(one.anchors);
    const stacked = shiftOf(two.anchors);
    expect(single).toBeCloseTo(20, 0);
    expect(stacked).toBeLessThanOrEqual(single + 1);
  });
});
