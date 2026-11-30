// Real measured US airport surface winds from the Iowa Environmental Mesonet
// (IEM) ASOS/METAR "currents" feed:
//   https://mesonet.agron.iastate.edu/api/1/currents.json?network=<ST>_ASOS
// Pure logic: picks which state networks to fetch, parses the rows, compares
// the observations with the model's 10 m wind, and blends a bounded surface
// correction back into the model field. No DOM, no fetch.
import { distanceM, type LatLon } from './geo';
import { KT_TO_MPH, KT_TO_MS, MS_TO_MPH, uvToWind, windToUV, type UV } from './wind';

const HOUR_MS = 3_600_000;

/** Largest believable sustained ASOS wind, knots. Anything above is a bad row. */
export const MAX_ASOS_SKNT = 150;
/** Cap on the observed-minus-model bias vector, m/s. */
export const MAX_ASOS_BIAS_MS = 6;
/** Default oldest observation kept by the parser. */
export const ASOS_MAX_AGE_MS = 2 * HOUR_MS;
/** Observations stamped further than this past `nowMs` are clock errors. */
export const ASOS_FUTURE_SLACK_MS = 30 * 60_000;
/** Stations needed before the surface correction is applied at all. */
export const MIN_ASOS_STATIONS = 2;
/** Station count at which the correction reaches full confidence. */
export const FULL_CONFIDENCE_STATIONS = 5;
/** Largest share of the bias ever added to the model. */
export const MAX_ASOS_BLEND = 0.65;
/** Full-strength correction at or below this height AGL, metres. */
export const ASOS_FULL_ALT_M = 50;
/** No correction at or above this height AGL, metres. */
export const ASOS_ZERO_ALT_M = 800;
/** Recent window (before `nowMs`) that receives the full correction. */
export const ASOS_RECENT_WINDOW_MS = 6 * HOUR_MS;
/** e-folding time of the correction outside the recent window, hours. */
export const ASOS_DECAY_HOURS = 4;

/**
 * Approximate geographic centres of the 48 contiguous states plus DC,
 * keyed by USPS code. Used only to choose which IEM `<ST>_ASOS` networks to
 * download, so a few tens of km of error does not matter.
 */
export const US_STATE_CENTERS: Readonly<Record<string, LatLon>> = {
  AL: { lat: 32.8, lon: -86.8 },
  AZ: { lat: 34.3, lon: -111.7 },
  AR: { lat: 34.9, lon: -92.4 },
  CA: { lat: 37.2, lon: -119.5 },
  CO: { lat: 39.0, lon: -105.5 },
  CT: { lat: 41.6, lon: -72.7 },
  DE: { lat: 39.0, lon: -75.5 },
  DC: { lat: 38.9, lon: -77.03 },
  FL: { lat: 28.6, lon: -82.4 },
  GA: { lat: 32.7, lon: -83.4 },
  ID: { lat: 44.4, lon: -114.6 },
  IL: { lat: 40.0, lon: -89.2 },
  IN: { lat: 39.9, lon: -86.3 },
  IA: { lat: 42.1, lon: -93.5 },
  KS: { lat: 38.5, lon: -98.4 },
  KY: { lat: 37.5, lon: -85.3 },
  LA: { lat: 31.1, lon: -92.0 },
  ME: { lat: 45.4, lon: -69.2 },
  MD: { lat: 39.05, lon: -76.8 },
  MA: { lat: 42.3, lon: -71.8 },
  MI: { lat: 44.3, lon: -85.4 },
  MN: { lat: 46.3, lon: -94.3 },
  MS: { lat: 32.7, lon: -89.7 },
  MO: { lat: 38.4, lon: -92.5 },
  MT: { lat: 47.0, lon: -109.6 },
  NE: { lat: 41.5, lon: -99.8 },
  NV: { lat: 39.3, lon: -116.6 },
  NH: { lat: 43.7, lon: -71.6 },
  NJ: { lat: 40.2, lon: -74.7 },
  NM: { lat: 34.4, lon: -106.1 },
  NY: { lat: 42.9, lon: -75.5 },
  NC: { lat: 35.55, lon: -79.4 },
  ND: { lat: 47.5, lon: -100.5 },
  OH: { lat: 40.3, lon: -82.8 },
  OK: { lat: 35.5, lon: -97.5 },
  OR: { lat: 43.9, lon: -120.6 },
  PA: { lat: 40.9, lon: -77.8 },
  RI: { lat: 41.7, lon: -71.5 },
  SC: { lat: 33.9, lon: -80.9 },
  SD: { lat: 44.4, lon: -100.2 },
  TN: { lat: 35.9, lon: -86.4 },
  TX: { lat: 31.3, lon: -99.3 },
  UT: { lat: 39.3, lon: -111.7 },
  VT: { lat: 44.1, lon: -72.7 },
  VA: { lat: 37.6, lon: -78.6 },
  WA: { lat: 47.4, lon: -120.5 },
  WV: { lat: 38.65, lon: -80.6 },
  WI: { lat: 44.6, lon: -89.9 },
  WY: { lat: 43.0, lon: -107.5 },
};

/**
 * A point's own nearest state centre is always a candidate when it lies
 * within this distance, even if it is farther than `maxRadiusKm` (big states
 * such as Texas or Montana put many of their airports far from the centre).
 */
const NEAREST_STATE_MAX_KM = 900;

/**
 * Pick the IEM `<ST>_ASOS` networks that cover the given points: every state
 * whose centre lies within `maxRadiusKm` of any point, plus each point's own
 * nearest state, ranked by closest approach and capped at `maxNetworks`.
 * Returns e.g. `['IA_ASOS', 'MO_ASOS', 'IL_ASOS']`.
 */
export function asosNetworksNear(
  points: readonly LatLon[],
  maxRadiusKm = 450,
  maxNetworks = 5,
): string[] {
  if (maxNetworks <= 0) return [];
  const valid = points.filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon));
  if (valid.length === 0) return [];

  const codes = Object.keys(US_STATE_CENTERS);
  const best = new Map<string, number>(); // state -> closest approach, km
  const chosen = new Set<string>();

  for (const p of valid) {
    let nearest: string | null = null;
    let nearestKm = Infinity;
    for (const code of codes) {
      const km = distanceM(p, US_STATE_CENTERS[code]) / 1000;
      const prev = best.get(code);
      if (prev === undefined || km < prev) best.set(code, km);
      if (km <= maxRadiusKm) chosen.add(code);
      if (km < nearestKm) {
        nearestKm = km;
        nearest = code;
      }
    }
    if (nearest !== null && nearestKm <= NEAREST_STATE_MAX_KM) chosen.add(nearest);
  }

  return [...chosen]
    .sort((a, b) => (best.get(a) ?? Infinity) - (best.get(b) ?? Infinity) || a.localeCompare(b))
    .slice(0, maxNetworks)
    .map((code) => `${code}_ASOS`);
}

/** IEM currents URL for one network, e.g. `IA_ASOS`. */
export function iemAsosUrl(network: string): string {
  return `https://mesonet.agron.iastate.edu/api/1/currents.json?network=${encodeURIComponent(network)}`;
}

export interface AsosWindObs {
  station: string;
  name: string;
  state: string;
  lat: number;
  lon: number;
  speedKt: number;
  speedMs: number;
  speedMph: number;
  /** Meteorological direction the wind blows FROM, degrees (0 when calm). */
  fromDeg: number;
  /** Eastward wind, m/s. */
  u: number;
  /** Northward wind, m/s. */
  v: number;
  gustKt: number | null;
  /** Observation time, epoch ms (UTC). */
  validMs: number;
}

function finiteNum(x: unknown): number | null {
  return typeof x === 'number' && Number.isFinite(x) ? x : null;
}

function str(x: unknown): string {
  return typeof x === 'string' ? x.trim() : '';
}

/** Parse an ISO-8601 UTC stamp such as `2026-11-26T04:15:00Z`; null otherwise. */
function parseIsoMs(x: unknown): number | null {
  if (typeof x !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(x.trim())) return null;
  const ms = Date.parse(x.trim());
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Parse an IEM `currents.json` response into surface wind observations.
 *
 * Rules (METAR conventions):
 * - `sknt === 0` is calm: kept with u = v = 0.
 * - `drct === 0` with `sknt > 0` means variable / missing direction: dropped.
 * - Rows without finite lat/lon, `drct` in 0..360, `sknt` in 0..150 or a
 *   valid ISO `utc_valid` are dropped.
 * - With `nowMs`, rows older than `maxAgeMs` (or stamped more than 30 min in
 *   the future) are dropped.
 */
export function parseIemAsosCurrents(
  raw: unknown,
  nowMs?: number,
  maxAgeMs = ASOS_MAX_AGE_MS,
): AsosWindObs[] {
  if (!raw || typeof raw !== 'object') return [];
  const data = (raw as { data?: unknown }).data;
  if (!Array.isArray(data)) return [];
  const checkAge = typeof nowMs === 'number' && Number.isFinite(nowMs);

  const out: AsosWindObs[] = [];
  for (const row of data) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    const station = str(r.station);
    const lat = finiteNum(r.lat);
    const lon = finiteNum(r.lon);
    const drct = finiteNum(r.drct);
    const sknt = finiteNum(r.sknt);
    const validMs = parseIsoMs(r.utc_valid);
    if (!station || lat === null || lon === null || drct === null || sknt === null || validMs === null) continue;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) continue;
    if (drct < 0 || drct > 360) continue;
    if (sknt < 0 || sknt > MAX_ASOS_SKNT) continue;
    if (drct === 0 && sknt > 0) continue; // variable / missing direction
    if (checkAge) {
      if (nowMs - validMs > maxAgeMs) continue;
      if (validMs - nowMs > ASOS_FUTURE_SLACK_MS) continue;
    }

    const speedMs = sknt * KT_TO_MS;
    const calm = sknt === 0;
    const uv = calm ? { u: 0, v: 0 } : windToUV(speedMs, drct);
    const gust = finiteNum(r.gust);
    out.push({
      station,
      name: str(r.name) || station,
      state: str(r.state),
      lat,
      lon,
      speedKt: sknt,
      speedMs,
      speedMph: sknt * KT_TO_MPH,
      fromDeg: calm ? 0 : drct % 360,
      u: uv.u,
      v: uv.v,
      gustKt: gust !== null && gust > 0 && gust <= 250 ? gust : null,
      validMs,
    });
  }
  return out;
}

export interface AsosBiasSample {
  station: string;
  name: string;
  state: string;
  distKm: number;
  validMs: number;
  obsSpeedMph: number;
  obsFromDeg: number;
  modelSpeedMph: number;
  modelFromDeg: number;
  gustKt: number | null;
}

export interface AsosBiasSummary {
  /** Weighted observed-minus-model eastward bias, m/s (vector-capped). */
  biasU: number;
  /** Weighted observed-minus-model northward bias, m/s (vector-capped). */
  biasV: number;
  /** Magnitude of the (capped) bias vector, mph. */
  biasMph: number;
  /** True when the raw bias exceeded `MAX_ASOS_BIAS_MS` and was scaled down. */
  capped: boolean;
  /** Weighted mean observed wind (vector mean), mph and FROM bearing. */
  obsSpeedMph: number;
  obsFromDeg: number;
  /** Weighted mean model 10 m wind at the same stations/times, mph and FROM bearing. */
  modelSpeedMph: number;
  modelFromDeg: number;
  /** Stations within the radius that had a model value. */
  stationCount: number;
  /** Up to 3 nearest contributing stations, closest first. */
  samples: AsosBiasSample[];
}

const EMPTY_BIAS: AsosBiasSummary = {
  biasU: 0,
  biasV: 0,
  biasMph: 0,
  capped: false,
  obsSpeedMph: 0,
  obsFromDeg: 0,
  modelSpeedMph: 0,
  modelFromDeg: 0,
  stationCount: 0,
  samples: [],
};

/** Scale a vector down so its length is at most `max`. */
function capVector(u: number, v: number, max: number): { u: number; v: number; capped: boolean } {
  const mag = Math.hypot(u, v);
  if (mag <= max || mag === 0) return { u, v, capped: false };
  const k = max / mag;
  return { u: u * k, v: v * k, capped: true };
}

/**
 * Inverse-distance weighted observed-minus-model 10 m wind bias around
 * `target`. `modelWind10mMs` returns the model wind in m/s at a station's
 * position and observation time, or null when it has no value there.
 */
export function computeAsosWindBias(
  obs: readonly AsosWindObs[],
  target: LatLon,
  modelWind10mMs: (lat: number, lon: number, t: number) => UV | null,
  radiusKm = 180,
): AsosBiasSummary {
  const nearby = obs
    .map((s) => ({ s, distKm: distanceM(target, s) / 1000 }))
    .filter((x) => Number.isFinite(x.distKm) && x.distKm <= radiusKm)
    .sort((a, b) => a.distKm - b.distKm);

  let wSum = 0;
  let du = 0;
  let dv = 0;
  let ou = 0;
  let ov = 0;
  let mu = 0;
  let mv = 0;
  let count = 0;
  const samples: AsosBiasSample[] = [];

  for (const { s, distKm } of nearby) {
    const m = modelWind10mMs(s.lat, s.lon, s.validMs);
    if (!m || !Number.isFinite(m.u) || !Number.isFinite(m.v)) continue;
    const w = 1 / Math.max(25, distKm);
    wSum += w;
    du += w * (s.u - m.u);
    dv += w * (s.v - m.v);
    ou += w * s.u;
    ov += w * s.v;
    mu += w * m.u;
    mv += w * m.v;
    count++;
    if (samples.length < 3) {
      const mp = uvToWind(m.u, m.v);
      samples.push({
        station: s.station,
        name: s.name,
        state: s.state,
        distKm,
        validMs: s.validMs,
        obsSpeedMph: s.speedMph,
        obsFromDeg: s.fromDeg,
        modelSpeedMph: mp.speed * MS_TO_MPH,
        modelFromDeg: mp.fromDeg,
        gustKt: s.gustKt,
      });
    }
  }

  if (count === 0 || wSum <= 0) return { ...EMPTY_BIAS, samples: [] };

  const bias = capVector(du / wSum, dv / wSum, MAX_ASOS_BIAS_MS);
  const o = uvToWind(ou / wSum, ov / wSum);
  const md = uvToWind(mu / wSum, mv / wSum);
  return {
    biasU: bias.u,
    biasV: bias.v,
    biasMph: Math.hypot(bias.u, bias.v) * MS_TO_MPH,
    capped: bias.capped,
    obsSpeedMph: o.speed * MS_TO_MPH,
    obsFromDeg: o.fromDeg,
    modelSpeedMph: md.speed * MS_TO_MPH,
    modelFromDeg: md.fromDeg,
    stationCount: count,
    samples,
  };
}

/** Height weight: 1 at or below 50 m AGL, linear to 0 at 800 m. */
export function asosAltitudeWeight(zM: number): number {
  if (!Number.isFinite(zM)) return 0;
  if (zM <= ASOS_FULL_ALT_M) return 1;
  if (zM >= ASOS_ZERO_ALT_M) return 0;
  return (ASOS_ZERO_ALT_M - zM) / (ASOS_ZERO_ALT_M - ASOS_FULL_ALT_M);
}

/**
 * Time weight: 1 inside the recent observation window `[now - 6 h, now]`,
 * decaying as `exp(-ageH / 4)` with the hours outside that window (so far
 * past and far-future forecast hours stay close to the pure model).
 */
export function asosTimeWeight(tMs: number, nowMs: number): number {
  if (!Number.isFinite(tMs) || !Number.isFinite(nowMs)) return 0;
  const start = nowMs - ASOS_RECENT_WINDOW_MS;
  if (tMs >= start && tMs <= nowMs) return 1;
  const ageH = (tMs > nowMs ? tMs - nowMs : start - tMs) / HOUR_MS;
  return Math.exp(-ageH / ASOS_DECAY_HOURS);
}

/** Confidence: `0.65 * min(1, n / 5)`, and 0 below 2 stations. */
export function asosConfidence(stationCount: number): number {
  if (!Number.isFinite(stationCount) || stationCount < MIN_ASOS_STATIONS) return 0;
  return MAX_ASOS_BLEND * Math.min(1, stationCount / FULL_CONFIDENCE_STATIONS);
}

/**
 * Nudge a model wind (m/s) toward the airport observations. The weight is
 * altitude taper x time taper x station-count confidence, so it only acts in
 * the surface layer, near the observation time, and with >= 2 stations.
 */
export function blendAsosCorrection(
  baseWind: UV,
  bias: { biasU: number; biasV: number; stationCount: number },
  zM: number,
  tMs: number,
  nowMs: number,
): UV {
  const base = { u: baseWind.u, v: baseWind.v };
  if (!Number.isFinite(bias.biasU) || !Number.isFinite(bias.biasV)) return base;
  const w = asosConfidence(bias.stationCount) * asosAltitudeWeight(zM) * asosTimeWeight(tMs, nowMs);
  if (w <= 0) return base;
  const b = capVector(bias.biasU, bias.biasV, MAX_ASOS_BIAS_MS);
  return { u: base.u + w * b.u, v: base.v + w * b.v };
}
