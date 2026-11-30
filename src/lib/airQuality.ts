// Ground PM2.5 meters from the USFS AirFire / EPA Fire & Smoke Map public
// exports: regulatory AirNow monitors and EPA-processed Clarity low-cost
// sensors. Pure parsing + statistics: no DOM, no fetch.
import { distanceM, type LatLon } from './geo';

export type AqNetwork = 'airnow' | 'clarity';

export type AqCategory = 'Good' | 'Moderate' | 'USG' | 'Unhealthy' | 'Very Unhealthy' | 'Hazardous';

export const AQ_CATEGORY_LABEL: Record<AqCategory, string> = {
  Good: 'Good',
  Moderate: 'Moderate',
  USG: 'Unhealthy for Sensitive Groups',
  Unhealthy: 'Unhealthy',
  'Very Unhealthy': 'Very Unhealthy',
  Hazardous: 'Hazardous',
};

export const AQ_NETWORK_LABEL: Record<AqNetwork, string> = {
  airnow: 'EPA AirNow',
  clarity: 'Clarity Sensor',
};

export interface AqStation {
  id: string;
  name: string;
  network: AqNetwork;
  deviceType: string | null;
  lat: number;
  lon: number;
  /** PM2.5 used for the AQI: the 1 h value when present, else the NowCast, µg/m³. */
  pm25: number;
  pm25_1hr: number | null;
  pm25Nowcast: number | null;
  /** Last valid observation time, epoch ms (UTC), or null when unparseable. */
  updatedMs: number | null;
  aqi: number;
  category: AqCategory;
  color: string;
}

interface Breakpoint {
  cLo: number;
  cHi: number;
  iLo: number;
  iHi: number;
  category: AqCategory;
  color: string;
}

/** 2024 US EPA PM2.5 (24 h) AQI breakpoints, µg/m³. */
export const PM25_BREAKPOINTS: readonly Breakpoint[] = [
  { cLo: 0, cHi: 9.0, iLo: 0, iHi: 50, category: 'Good', color: '#22c55e' },
  { cLo: 9.1, cHi: 35.4, iLo: 51, iHi: 100, category: 'Moderate', color: '#eab308' },
  { cLo: 35.5, cHi: 55.4, iLo: 101, iHi: 150, category: 'USG', color: '#f97316' },
  { cLo: 55.5, cHi: 125.4, iLo: 151, iHi: 200, category: 'Unhealthy', color: '#ef4444' },
  { cLo: 125.5, cHi: 225.4, iLo: 201, iHi: 300, category: 'Very Unhealthy', color: '#a855f7' },
  { cLo: 225.5, cHi: 325.4, iLo: 301, iHi: 500, category: 'Hazardous', color: '#991b1b' },
];

/**
 * US AQI for a PM2.5 concentration. The concentration is truncated to 0.1
 * µg/m³ as EPA does, then linearly interpolated inside its breakpoint band.
 * Values past the top of the scale are reported as 500.
 */
export function pm25ToAqi(ugM3: number): { aqi: number; category: AqCategory; color: string } {
  const c = Number.isFinite(ugM3) ? Math.floor(Math.max(0, ugM3) * 10 + 1e-9) / 10 : 0;
  for (const b of PM25_BREAKPOINTS) {
    if (c <= b.cHi) {
      const aqi = Math.round(((b.iHi - b.iLo) / (b.cHi - b.cLo)) * (Math.max(c, b.cLo) - b.cLo) + b.iLo);
      return { aqi, category: b.category, color: b.color };
    }
  }
  const top = PM25_BREAKPOINTS[PM25_BREAKPOINTS.length - 1];
  return { aqi: 500, category: top.category, color: top.color };
}

/** Readings above this are instrument faults, not air, µg/m³. */
export const PM25_MAX_PLAUSIBLE = 2000;
/** Stations whose last valid reading is older than this are dropped. */
export const AQ_STALE_MS = 6 * 3_600_000;

/** `" 12.6"` -> 12.6; `NA`, blanks, negatives, non-finite and absurd values -> null. */
export function parsePm25(v: unknown): number | null {
  let n: number;
  if (typeof v === 'number') n = v;
  else if (typeof v === 'string') {
    const s = v.trim();
    if (!s || /^na$/i.test(s)) return null;
    n = Number(s);
  } else return null;
  if (!Number.isFinite(n) || n < 0 || n > PM25_MAX_PLAUSIBLE) return null;
  return n;
}

/** `"YYYY-MM-DD HH:MM:SS"` (UTC) -> epoch ms, or null. */
export function parseAirFireTime(v: unknown): number | null {
  if (typeof v !== 'string') return null;
  const m = /^\s*(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(v);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = [m[1], m[2], m[3], m[4], m[5], m[6] ?? '0'].map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return null;
  const ms = Date.UTC(y, mo - 1, d, h, mi, s);
  return Number.isFinite(ms) ? ms : null;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/**
 * Parse an AirFire `fasm_*_PM2.5_latest.geojson` FeatureCollection. Features
 * without a usable position or PM2.5 value are skipped; with `nowMs`, so are
 * stations whose last valid reading is older than 6 hours (or undated).
 */
export function parseAirFireGeoJson(raw: unknown, network: AqNetwork, nowMs?: number): AqStation[] {
  const feats = (raw as { features?: unknown } | null)?.features;
  if (!Array.isArray(feats)) return [];
  const out: AqStation[] = [];
  for (const f of feats) {
    const g = (f as { geometry?: { type?: unknown; coordinates?: unknown } } | null)?.geometry;
    if (!g || g.type !== 'Point' || !Array.isArray(g.coordinates)) continue;
    const lon = Number(g.coordinates[0]);
    const lat = Number(g.coordinates[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
    const pr = ((f as { properties?: unknown }).properties ?? {}) as Record<string, unknown>;
    const pm25_1hr = parsePm25(pr['PM2.5_1hr']);
    const pm25Nowcast = parsePm25(pr['PM2.5_nowcast']);
    const pm25 = pm25_1hr ?? pm25Nowcast;
    if (pm25 === null) continue;
    const updatedMs = parseAirFireTime(pr.lastValidUTCTime);
    if (nowMs !== undefined && (updatedMs === null || nowMs - updatedMs > AQ_STALE_MS)) continue;
    const id = str(pr.monitorID) ?? `${network}:${lat.toFixed(4)},${lon.toFixed(4)}`;
    out.push({
      id,
      name: str(pr.siteName) ?? id,
      network,
      deviceType: str(pr.deviceType),
      lat,
      lon,
      pm25,
      pm25_1hr,
      pm25Nowcast,
      updatedMs,
      ...pm25ToAqi(pm25),
    });
  }
  return out;
}

/**
 * Trim an AirFire export to the fields `parseAirFireGeoJson` reads, so a cached
 * copy is a fraction of the ~0.6-0.9 MB original.
 */
export function slimAirFireGeoJson(raw: unknown): GeoJSON.FeatureCollection {
  const feats = (raw as { features?: unknown } | null)?.features;
  const keep = ['monitorID', 'siteName', 'dataSource', 'deviceType', 'lastValidUTCTime', 'PM2.5_nowcast', 'PM2.5_1hr'];
  const features: GeoJSON.Feature[] = [];
  if (Array.isArray(feats)) {
    for (const f of feats) {
      const g = (f as { geometry?: GeoJSON.Geometry } | null)?.geometry;
      if (!g || g.type !== 'Point') continue;
      const pr = ((f as { properties?: unknown }).properties ?? {}) as Record<string, unknown>;
      const props: Record<string, unknown> = {};
      for (const k of keep) if (pr[k] !== undefined && pr[k] !== null) props[k] = pr[k];
      features.push({ type: 'Feature', properties: props, geometry: { type: 'Point', coordinates: g.coordinates.slice(0, 2) } });
    }
  }
  return { type: 'FeatureCollection', features };
}

/** Map source data: one Point per station, regulatory monitors drawn last (on top). */
export function buildAqGeoJson(stations: readonly AqStation[]): GeoJSON.FeatureCollection {
  const ordered = [...stations].sort((a, b) => (a.network === b.network ? a.pm25 - b.pm25 : a.network === 'clarity' ? -1 : 1));
  return {
    type: 'FeatureCollection',
    features: ordered.map((s) => {
      const props: Record<string, string | number> = {
        id: s.id,
        name: s.name,
        network: s.network,
        pm25: s.pm25,
        aqi: s.aqi,
        category: s.category,
        color: s.color,
      };
      if (s.pm25_1hr !== null) props.pm1h = s.pm25_1hr;
      if (s.pm25Nowcast !== null) props.nowcast = s.pm25Nowcast;
      if (s.updatedMs !== null) props.updatedMs = s.updatedMs;
      if (s.deviceType) props.deviceType = s.deviceType;
      return { type: 'Feature', properties: props, geometry: { type: 'Point', coordinates: [s.lon, s.lat] } };
    }),
  };
}

export interface NearbyAqStation {
  station: AqStation;
  distanceKm: number;
}

export interface DownwindAqSummary {
  target: LatLon;
  radiusKm: number;
  /** Stations within `radiusKm`, closest first. */
  nearby: NearbyAqStation[];
  /** Highest PM2.5 inside `radiusKm`, or null when none. */
  peak: NearbyAqStation | null;
  /** Median PM2.5 of the ring `radiusKm..3*radiusKm`, or null when the ring is empty. */
  backgroundMedian: number | null;
  backgroundCount: number;
  /** Spike threshold that was applied, µg/m³. */
  thresholdUgM3: number;
  /** Peak is at least 25 µg/m³ and twice the regional background (12 µg/m³ when unknown). */
  elevated: boolean;
}

export function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * Ground PM2.5 around a point (the plume centroid): what the meters inside
 * `radiusKm` read, against the regional background from the surrounding ring.
 */
export function summarizeDownwindAq(stations: readonly AqStation[], target: LatLon, radiusKm = 120): DownwindAqSummary {
  const r = Math.max(0, radiusKm);
  const nearby: NearbyAqStation[] = [];
  const ring: number[] = [];
  for (const s of stations) {
    const d = distanceM(target, s) / 1000;
    if (d <= r) nearby.push({ station: s, distanceKm: d });
    else if (d <= r * 3) ring.push(s.pm25);
  }
  nearby.sort((a, b) => a.distanceKm - b.distanceKm);
  let peak: NearbyAqStation | null = null;
  for (const n of nearby) if (!peak || n.station.pm25 > peak.station.pm25) peak = n;
  const backgroundMedian = median(ring);
  const thresholdUgM3 = Math.max(25, (backgroundMedian ?? 12) * 2);
  return {
    target,
    radiusKm: r,
    nearby,
    peak,
    backgroundMedian,
    backgroundCount: ring.length,
    thresholdUgM3,
    elevated: nearby.length > 0 && !!peak && peak.station.pm25 >= thresholdUgM3,
  };
}
