import { describe, expect, it } from 'vitest';
import {
  ALERT_MAX_KM,
  ALERT_MATCH_KM,
  ALERT_WEIGHT,
  RADAR_MAX_KM,
  RADAR_WEIGHT,
  buildCorrectionPlan,
} from './correction';
import { distanceM } from './geo';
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
/** Model position at hour 6 of `eastTrack`. */
const H6 = { lat: 40, lon: -99.4 };

describe('radar echo anchors', () => {
  it('places the echo centroid as an absolute observation, not a delta', () => {
    const plan = buildCorrectionPlan({
      track,
      startMs: T0,
      nowMs: T0 + 12 * HOUR,
      radar: [{ timeMs: T0 + 6 * HOUR, shiftKm: 20, shiftBearing: 90, hasEcho: true }],
    });
    expect(plan.anchors).toHaveLength(1);
    const a = plan.anchors[0];
    expect(a.kind).toBe('radar');
    expect(a.weight).toBe(RADAR_WEIGHT);
    expect(a.maxKm).toBe(RADAR_MAX_KM);
    expect(a.timeMs).toBe(T0 + 6 * HOUR);
    expect(distanceM(a.model, H6) / 1000).toBeLessThan(0.5);
    expect(distanceM(a.model, a.obs) / 1000).toBeCloseTo(20, 0);
    expect(a.obs.lon).toBeGreaterThan(a.model.lon);
  });

  it('drops echoes with no precipitation or no displacement', () => {
    const plan = buildCorrectionPlan({
      track,
      startMs: T0,
      nowMs: T0 + 12 * HOUR,
      radar: [
        { timeMs: T0 + 3 * HOUR, shiftKm: 12, shiftBearing: 90, hasEcho: false },
        { timeMs: T0 + 4 * HOUR, shiftKm: 0, shiftBearing: 90, hasEcho: true },
      ],
    });
    expect(plan.anchors).toEqual([]);
    expect(plan.radarUsed).toBe(0);
  });

  it('ignores samples outside the hindcast window', () => {
    const plan = buildCorrectionPlan({
      track,
      startMs: T0,
      nowMs: T0 + 12 * HOUR,
      radar: [
        { timeMs: T0 - HOUR, shiftKm: 20, shiftBearing: 90, hasEcho: true },
        { timeMs: T0 + 13 * HOUR, shiftKm: 20, shiftBearing: 90, hasEcho: true },
      ],
    });
    expect(plan.anchors).toHaveLength(0);
  });
});

describe('alert anchors', () => {
  it('anchors a matching alert on its own centroid', () => {
    const at = { lat: 40.3, lon: -99.2 };
    const plan = buildCorrectionPlan({
      track,
      startMs: T0,
      nowMs: T0 + 12 * HOUR,
      alerts: [{ id: 'X', event: 'Hazmat', at, onsetMs: T0 + 6 * HOUR }],
    });
    expect(plan.alertsUsed).toBe(1);
    const a = plan.anchors[0];
    expect(a.kind).toBe('alert');
    expect(a.obs.lat).toBeCloseTo(at.lat, 9);
    expect(a.obs.lon).toBeCloseTo(at.lon, 9);
    expect(a.weight).toBe(ALERT_WEIGHT);
    expect(a.maxKm).toBe(ALERT_MAX_KM);
    expect(a.obsKm).toBeCloseTo(distanceM(H6, at) / 1000, 6);
  });

  it('rejects an alert that belongs to a different event', () => {
    const plan = buildCorrectionPlan({
      track,
      startMs: T0,
      nowMs: T0 + 12 * HOUR,
      alerts: [{ id: 'X', event: 'Hazmat', at: { lat: 48, lon: -88 }, onsetMs: T0 + 6 * HOUR }],
    });
    expect(plan.anchors).toEqual([]);
    expect(plan.notes).toContain('model only - no usable observation');
  });

  it('keeps an alert that is just inside the match radius', () => {
    const model = { lat: 40, lon: -99.4 };
    const at = { lat: model.lat, lon: model.lon + 0.03 * (ALERT_MATCH_KM / 3) };
    const plan = buildCorrectionPlan({
      track,
      startMs: T0,
      nowMs: T0 + 12 * HOUR,
      alerts: [{ id: 'X', event: 'Hazmat', at, onsetMs: T0 + 6 * HOUR }],
    });
    expect(plan.anchors).toHaveLength(1);
    expect(plan.anchors[0].obsKm).toBeLessThan(ALERT_MATCH_KM);
  });
});

describe('plan bookkeeping', () => {
  it('sorts anchors by time and explains what it used', () => {
    const plan = buildCorrectionPlan({
      track,
      startMs: T0,
      nowMs: T0 + 12 * HOUR,
      radar: [{ timeMs: T0 + 8 * HOUR, shiftKm: 15, shiftBearing: 90, hasEcho: true }],
      alerts: [{ id: 'X', event: 'Hazmat', at: { lat: 40.2, lon: -99 }, onsetMs: T0 + 4 * HOUR }],
    });
    expect(plan.anchors.map((a) => a.kind)).toEqual(['alert', 'radar']);
    expect(plan.notes).toEqual([
      '1 radar echo anchor (half weight, 50 km cap)',
      '1 alert anchor (onset match within 400 km)',
    ]);
  });

  it('is inert with no observations', () => {
    const plan = buildCorrectionPlan({ track, startMs: T0, nowMs: T0 + 12 * HOUR });
    expect(plan.anchors).toEqual([]);
    expect(plan.notes).toEqual(['model only - no usable observation']);
  });
});
