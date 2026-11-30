// NWS alert helpers: classification, polygon centroids and the official
// radar-tracked storm motion in `parameters.eventMotionDescription`, e.g.
//   "2026-05-16T21:52:00-00:00...storm...245DEG...35KT...41.23,-91.45"
// The DEG value is the direction the storm moves FROM (meteorological).
import { KT_TO_MPH, KT_TO_MS, normDeg, windToUV } from './wind';
import type { LatLon } from './geo';

export interface StormMotion {
  /** ISO time of the radar fix, if present. */
  time: string | null;
  timeMs: number | null;
  /** "storm", "storms", "ash", ... */
  kind: string;
  /** Direction the storm is coming FROM. */
  fromDeg: number;
  /** Heading the storm is moving TOWARD. */
  towardDeg: number;
  speedKt: number;
  speedMph: number;
  /** Motion vector, m/s (east, north). */
  u: number;
  v: number;
  /** Radar-tracked positions (one for a cell, several for a line). */
  points: LatLon[];
}

/** Parse an NWS eventMotionDescription (string or the API's one-element array). */
export function parseEventMotion(input: string | string[] | null | undefined): StormMotion | null {
  const raw = Array.isArray(input) ? input[0] : input;
  if (!raw || typeof raw !== 'string') return null;
  const s = raw.trim();
  const mot = /(\d{1,3})\s*DEG\W*?(\d{1,3})\s*KTS?/i.exec(s);
  if (!mot) return null;
  const fromDeg = Number(mot[1]);
  const speedKt = Number(mot[2]);
  if (!Number.isFinite(fromDeg) || fromDeg > 360 || !Number.isFinite(speedKt)) return null;

  const timeMatch = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)/.exec(s);
  const time = timeMatch ? timeMatch[1] : null;
  let timeMs: number | null = null;
  if (time) {
    const iso = time.replace(/-00:?00$/, 'Z');
    const t = Date.parse(iso);
    timeMs = Number.isFinite(t) ? t : null;
  }
  const kindMatch = /\.\.\.\s*([A-Za-z ]+?)\s*\.\.\./.exec(s);
  const kind = kindMatch ? kindMatch[1].toLowerCase() : 'storm';

  const tail = s.slice(mot.index + mot[0].length);
  const points: LatLon[] = [];
  const re = /(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tail))) {
    const lat = Number(m[1]);
    let lon = Number(m[2]);
    // Some CONUS/PR products give west longitudes without a minus sign (60..135),
    // while Western Pacific products (Guam ~144E, Wake ~166E) are genuinely east.
    if (lon > 60 && lon < 135) lon = -lon;
    if (Math.abs(lat) <= 90 && Math.abs(lon) <= 180) points.push({ lat, lon });
  }

  const { u, v } = windToUV(speedKt * KT_TO_MS, fromDeg);
  return {
    time,
    timeMs,
    kind,
    fromDeg: normDeg(fromDeg),
    towardDeg: normDeg(fromDeg + 180),
    speedKt,
    speedMph: speedKt * KT_TO_MPH,
    u,
    v,
    points,
  };
}

export type AlertCategory =
  | 'tornado'
  | 'hurricane'
  | 'tropical'
  | 'air'
  | 'severe'
  | 'flood'
  | 'wind'
  | 'marine'
  | 'winter'
  | 'statement'
  | 'other';

export interface AlertClass {
  category: AlertCategory;
  color: string;
  /** Higher = more important. */
  priority: number;
  /** Worth listing as a trackable storm cell / eye. */
  trackable: boolean;
}

export const CATEGORY_COLORS: Record<AlertCategory, string> = {
  tornado: '#ef4444',
  hurricane: '#ff2e63',
  tropical: '#fb923c',
  air: '#e879f9',
  severe: '#f59e0b',
  flood: '#10b981',
  wind: '#c084fc',
  marine: '#38bdf8',
  winter: '#93c5fd',
  statement: '#00f0ff',
  other: '#64748b',
};

const AIR_HAZARD_RE =
  /air quality|air stagnation|hazardous materials|shelter in place|civil emergency|radiological|nuclear|ashfall|dense smoke|smoke|dust storm|blowing dust|pollution|chemical/;

export function classifyAlert(event: string | null | undefined): AlertClass {
  const e = (event ?? '').toLowerCase();
  const isWarning = e.includes('warning');
  const mk = (category: AlertCategory, warn: number, other: number, trackable: boolean): AlertClass => ({
    category,
    color: CATEGORY_COLORS[category],
    priority: isWarning ? warn : other,
    trackable,
  });
  if (e.includes('tornado')) return mk('tornado', 100, 62, isWarning);
  if (AIR_HAZARD_RE.test(e)) {
    const high = isWarning || e.includes('civil emergency') || e.includes('shelter in place') || e.includes('radiological');
    return {
      category: 'air',
      color: CATEGORY_COLORS.air,
      priority: high ? 90 : 66,
      trackable: true,
    };
  }
  if (e.includes('special marine')) return mk('marine', 58, 58, true);
  if (/hurricane force wind|gale|small craft|hazardous seas|freezing spray|marine|^storm (warning|watch)/.test(e)) {
    return mk('marine', 36, 22, false);
  }
  if (e.includes('extreme wind')) return mk('hurricane', 98, 90, true);
  if (e.includes('hurricane') || e.includes('typhoon')) return mk('hurricane', 96, 75, true);
  if (e.includes('tropical storm') || e.includes('storm surge')) return mk('tropical', 86, 65, true);
  if (e.includes('severe thunderstorm')) return mk('severe', 82, 52, isWarning);
  if (e.includes('flash flood') || e.includes('flood')) return mk('flood', e.includes('flash') ? 70 : 48, 30, false);
  if (e.includes('high wind') || e.includes('wind advisory')) return mk('wind', 60, 35, false);
  if (e.includes('winter storm') || e.includes('blizzard') || e.includes('ice storm')) return mk('winter', 46, 34, false);
  if (e.includes('special weather statement')) return mk('statement', 30, 30, false);
  return mk('other', 12, 10, false);
}

type Ring = number[][];
type Geometry =
  | { type: 'Polygon'; coordinates: Ring[] }
  | { type: 'MultiPolygon'; coordinates: Ring[][] }
  | { type: string; coordinates?: unknown };

function ringCentroid(ring: Ring): { a: number; x: number; y: number } {
  let a = 0;
  let cx = 0;
  let cy = 0;
  for (let k = 0; k < ring.length - 1; k++) {
    const [x0, y0] = ring[k];
    const [x1, y1] = ring[k + 1];
    const f = x0 * y1 - x1 * y0;
    a += f;
    cx += (x0 + x1) * f;
    cy += (y0 + y1) * f;
  }
  a /= 2;
  if (Math.abs(a) < 1e-12) {
    const n = Math.max(1, ring.length - 1);
    const sx = ring.slice(0, n).reduce((s, p) => s + p[0], 0);
    const sy = ring.slice(0, n).reduce((s, p) => s + p[1], 0);
    return { a: 0, x: sx / n, y: sy / n };
  }
  return { a, x: cx / (6 * a), y: cy / (6 * a) };
}

/** Area-weighted centroid of a Polygon / MultiPolygon (outer rings). */
export function geometryCentroid(geom: Geometry | null | undefined): LatLon | null {
  if (!geom) return null;
  let polys: Ring[][] = [];
  if (geom.type === 'Polygon') polys = [(geom as { coordinates: Ring[] }).coordinates];
  else if (geom.type === 'MultiPolygon') polys = (geom as { coordinates: Ring[][] }).coordinates;
  else return null;
  let A = 0;
  let X = 0;
  let Y = 0;
  let fallback: { x: number; y: number } | null = null;
  for (const poly of polys) {
    const outer = poly[0];
    if (!outer || outer.length < 3) continue;
    const c = ringCentroid(outer);
    fallback ??= c;
    const w = Math.abs(c.a);
    A += w;
    X += c.x * w;
    Y += c.y * w;
  }
  if (A > 0) return { lat: Y / A, lon: X / A };
  return fallback ? { lat: fallback.y, lon: fallback.x } : null;
}

export type NwsGeometry =
  | { type: 'Polygon'; coordinates: Ring[] }
  | { type: 'MultiPolygon'; coordinates: Ring[][] }
  | { type: string; coordinates?: unknown };

/** Merge one or more zone Polygon / MultiPolygon geometries into a single MultiPolygon (or Polygon). */
export function mergeZoneGeometries(geoms: readonly (NwsGeometry | null | undefined)[]): NwsGeometry | null {
  const polys: Ring[][] = [];
  for (const g of geoms) {
    if (!g) continue;
    if (g.type === 'Polygon' && Array.isArray(g.coordinates)) {
      polys.push(g.coordinates as Ring[]);
    } else if (g.type === 'MultiPolygon' && Array.isArray(g.coordinates)) {
      polys.push(...(g.coordinates as Ring[][]));
    }
  }
  if (polys.length === 0) return null;
  if (polys.length === 1) return { type: 'Polygon', coordinates: polys[0] };
  return { type: 'MultiPolygon', coordinates: polys };
}

/** True when an NWS alert mentions Iowa in its area, sender, or affected zones. */
export function isIowaAlert(f: NwsFeature): boolean {
  const p = f.properties ?? {};
  if ((p.affectedZones ?? []).some((z) => /\/(?:IA[CZ]\d{3})$/i.test(z))) return true;
  if (/\bIA\b|Iowa/i.test(p.areaDesc ?? '')) return true;
  if (/Des Moines|Quad Cities|Davenport|Sioux Falls|Omaha|La Crosse/i.test(p.senderName ?? '') && /\bIA\b|Iowa/i.test(`${p.areaDesc ?? ''} ${p.headline ?? ''}`)) {
    return true;
  }
  return false;
}

export interface NwsFeature {
  id?: string;
  geometry: NwsGeometry | null;
  properties: {
    id?: string;
    event?: string;
    headline?: string | null;
    areaDesc?: string;
    severity?: string;
    certainty?: string;
    urgency?: string;
    sent?: string;
    onset?: string | null;
    expires?: string;
    ends?: string | null;
    senderName?: string;
    description?: string;
    instruction?: string | null;
    affectedZones?: string[];
    parameters?: Record<string, string[] | string | undefined>;
  };
}

export interface StormCell extends LatLon {
  id: string;
  event: string;
  category: AlertCategory;
  color: string;
  priority: number;
  headline: string;
  areaDesc: string;
  severity: string;
  expires: string | null;
  onsetMs: number | null;
  sender: string;
  motion: StormMotion | null;
  /** True when the position comes from the radar fix rather than the polygon centroid. */
  radarFix: boolean;
  /** True when this alert affects Iowa. */
  inIowa?: boolean;
}

/** Turn NWS alert features into trackable storm cells, most important first. */
export function alertsToCells(features: NwsFeature[], max = 40): StormCell[] {
  const cells: StormCell[] = [];
  for (const f of features) {
    const p = f.properties ?? {};
    const cls = classifyAlert(p.event);
    const motion = parseEventMotion(p.parameters?.eventMotionDescription as string | string[] | undefined);
    if (!cls.trackable && !motion) continue;
    const fix = motion?.points[0] ?? null;
    const pos = fix ?? geometryCentroid(f.geometry);
    if (!pos) continue;
    const sevBoost = p.severity === 'Extreme' ? 6 : p.severity === 'Severe' ? 3 : 0;
    const rawOnset = p.onset ?? p.sent ?? null;
    const parsedOnset = rawOnset ? Date.parse(rawOnset) : NaN;
    cells.push({
      id: String(p.id ?? f.id ?? `${p.event}-${pos.lat}-${pos.lon}`),
      event: p.event ?? 'Alert',
      category: cls.category,
      color: cls.color,
      priority: cls.priority + sevBoost + (motion ? 5 : 0),
      headline: p.headline ?? p.event ?? '',
      areaDesc: p.areaDesc ?? '',
      severity: p.severity ?? 'Unknown',
      expires: p.ends ?? p.expires ?? null,
      onsetMs: Number.isFinite(parsedOnset) ? parsedOnset : null,
      sender: p.senderName ?? 'NWS',
      motion,
      radarFix: !!fix,
      inIowa: isIowaAlert(f),
      lat: pos.lat,
      lon: pos.lon,
    });
  }
  cells.sort((a, b) => b.priority - a.priority);
  return cells.slice(0, max);
}
