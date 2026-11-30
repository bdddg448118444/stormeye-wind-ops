// Observation anchors for the plume model.
//
// The forward model answers "where would the release drift with the forecast
// wind". Observations answer "where was it actually". Each anchor carries the
// absolute observed centroid, and the dispersion model reconciles with it by
// translating the live particles at the observation time and integrating on
// from there, so a measured displacement is carried forward by the wind
// instead of fading out.
//
// Anchors are evidence, not truth: every one is weighted down and capped, and
// the model bounds the cumulative translation it will accept. Several anchors
// of the same kind share that kind's single-anchor weight and cap (they are
// correlated evidence, not independent votes); distinct kinds add, under the
// global MAX_TOTAL_SHIFT_KM ceiling. No anchors means the model runs untouched.
import { bearingDeg, distanceM, metresPerDegree, wrapLon, type LatLon } from './geo';
import { positionAt, type TrackPoint } from './trajectory';
import type { DispersionAnchor } from './dispersion';

const HOUR = 3_600_000;

/** Radar echo is precipitation, not the plume: half weight, tight cap. */
export const RADAR_WEIGHT = 0.5;
export const RADAR_MAX_KM = 50;
/** A matching NWS alert is a real event at a known place; still centroid-level. */
export const ALERT_WEIGHT = 0.35;
export const ALERT_MAX_KM = 120;
/** A known-event alert further than this from the model is a different event. */
export const ALERT_MATCH_KM = 400;
/** Hard ceiling on the cumulative translation all anchors may apply, km. */
export const MAX_TOTAL_SHIFT_KM = 150;
/**
 * Alerts are accepted from slightly before the release (NWS onset timestamps
 * are often rounded or back-dated) up to now. An alert issued a day before the
 * release, or one whose onset is still in the future, is not evidence of where
 * this plume went.
 */
export const ALERT_GRACE_H = 2;
/** Echo centroids closer than this to the model waypoint carry no information. */
const MIN_ECHO_KM = 0.1;

export interface RadarAnchorInput {
  timeMs: number;
  /** Distance from the model waypoint to the echo centroid, km. */
  shiftKm: number;
  /** Bearing from the waypoint to the echo centroid, degrees. */
  shiftBearing: number;
  hasEcho: boolean;
}

export interface AlertAnchorInput {
  id: string;
  event: string;
  at: LatLon;
  onsetMs: number;
}

/** One observation, with enough context to draw and explain it. */
export interface ObsAnchor extends DispersionAnchor {
  kind: 'alert' | 'radar';
  label: string;
  /** Model centroid at the anchor time: where the evidence disagrees with it. */
  model: LatLon;
  /** Model-to-observed distance before weighting, km. */
  obsKm: number;
  /** Direction from the model centroid to the observation, degrees. */
  bearing: number;
}

export interface CorrectionPlan {
  anchors: ObsAnchor[];
  /** Human-readable explanation lines for the panel. */
  notes: string[];
  radarUsed: number;
  alertsUsed: number;
}

export interface CorrectionInput {
  track: TrackPoint[];
  startMs: number;
  nowMs: number;
  radar?: RadarAnchorInput[];
  alerts?: AlertAnchorInput[];
}

/**
 * Turn observations into anchors. A radar echo is measured against the model
 * waypoint it was sampled around, so it places an absolute observed centroid.
 * An alert is placed at its own centroid and rejected when the model is
 * nowhere near it, which means it describes a different event.
 */
export function buildCorrectionPlan(input: CorrectionInput): CorrectionPlan {
  const { track, startMs, nowMs } = input;
  const anchors: ObsAnchor[] = [];
  const notes: string[] = [];
  let radarUsed = 0;
  let alertsUsed = 0;

  for (const r of input.radar ?? []) {
    if (!r.hasEcho || r.shiftKm < MIN_ECHO_KM) continue;
    if (!Number.isFinite(r.timeMs)) continue;
    if (r.timeMs < startMs || r.timeMs > nowMs) continue;
    const model = positionAt(track, r.timeMs);
    if (!model) continue;
    const m = metresPerDegree(model.lat);
    const rad = (r.shiftBearing * Math.PI) / 180;
    const lat = model.lat + (Math.cos(rad) * r.shiftKm) / (m.mLat / 1000);
    const lon = wrapLon(model.lon + (Math.sin(rad) * r.shiftKm) / (m.mLon / 1000));
    anchors.push({
      timeMs: r.timeMs,
      kind: 'radar',
      group: 'radar',
      label: `+${Math.round((r.timeMs - startMs) / HOUR)}h echo`,
      obs: { lat, lon },
      weight: RADAR_WEIGHT,
      maxKm: RADAR_MAX_KM,
      model,
      obsKm: r.shiftKm,
      bearing: r.shiftBearing,
    });
    radarUsed++;
  }

  for (const a of input.alerts ?? []) {
    if (!(a.onsetMs >= startMs - ALERT_GRACE_H * HOUR && a.onsetMs <= nowMs)) continue;
    // A grace-window onset just before the release anchors the release itself.
    const timeMs = Math.max(startMs, a.onsetMs);
    const model = positionAt(track, timeMs);
    if (!model) continue;
    const obsKm = distanceM(model, a.at) / 1000;
    if (obsKm > ALERT_MATCH_KM) continue;
    anchors.push({
      timeMs,
      kind: 'alert',
      group: 'alert',
      label: a.event || a.id,
      obs: { lat: a.at.lat, lon: wrapLon(a.at.lon) },
      weight: ALERT_WEIGHT,
      maxKm: ALERT_MAX_KM,
      model,
      obsKm,
      bearing: bearingDeg(model, a.at),
    });
    alertsUsed++;
  }

  anchors.sort((x, y) => x.timeMs - y.timeMs);
  shareKindWeight(anchors);
  if (radarUsed) notes.push(`${radarUsed} radar echo anchor${radarUsed === 1 ? '' : 's'} (half weight, ${RADAR_MAX_KM} km cap)`);
  if (alertsUsed) notes.push(`${alertsUsed} alert anchor${alertsUsed === 1 ? '' : 's'} (onset match within ${ALERT_MATCH_KM} km)`);
  if (!anchors.length) notes.push('model only - no usable observation');

  return { anchors, notes, radarUsed, alertsUsed };
}

/** The fields of an NWS alert cell the anchor filter needs. */
export interface AlertCellLike {
  id: string;
  event: string;
  category: string;
  lat: number;
  lon: number;
  onsetMs: number | null;
}

/**
 * Alert anchors from classified NWS cells. Only `air` alerts (air quality,
 * hazmat, chemical / smoke) describe a plume; tornado, severe thunderstorm,
 * flood and marine warnings are storms and are never plume evidence.
 */
export function alertAnchorInputs(cells: readonly AlertCellLike[]): AlertAnchorInput[] {
  return cells.flatMap((c) =>
    c.category !== 'air' || c.onsetMs === null
      ? []
      : [{ id: c.id, event: c.event, at: { lat: c.lat, lon: c.lon }, onsetMs: c.onsetMs }],
  );
}

/**
 * Split each kind's weight across its anchors so that k agreeing anchors pull
 * exactly as far as one: sequential restarts compound as 1 - (1 - w_k)^k, so
 * w_k = 1 - (1 - w)^(1/k). The dispersion model additionally caps each kind's
 * cumulative translation at that kind's single-anchor `maxKm` (via `group`).
 * A lone anchor keeps its full weight unchanged.
 */
export function shareKindWeight(anchors: ObsAnchor[]): void {
  const counts = new Map<ObsAnchor['kind'], number>();
  for (const a of anchors) counts.set(a.kind, (counts.get(a.kind) ?? 0) + 1);
  for (const a of anchors) {
    const k = counts.get(a.kind) ?? 1;
    if (k > 1) a.weight = 1 - Math.pow(1 - a.weight, 1 / k);
  }
}
