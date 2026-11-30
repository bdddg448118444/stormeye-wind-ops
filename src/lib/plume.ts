// IAAAP lead-azide plume: source term, map geometry, waypoints and state
// lookup. The physics lives in dispersion.ts; this module turns snapshots into
// GeoJSON and human-readable positions.
import { bearingDeg, distanceM, type LatLon } from './geo';
import { LEVEL_INFO, type LevelKey } from './grid';
import { positionAt, type TrackPoint } from './trajectory';
import {
  CLOUD_DECADES,
  cloudCells,
  depositionCells,
  maxDepositionLoad,
  type DepositionCell,
  type DispersionResult,
  type DispersionSnapshot,
  type PlumePhase,
} from './dispersion';
import type { ReleaseMode, StabilityClass } from './plumePhysics';
import { plumeMaterial, type PlumeMaterialId } from './plumeMaterials';

export interface StateProps {
  name?: string;
}

export type StatesCollection = GeoJSON.FeatureCollection<GeoJSON.Geometry, StateProps>;

export interface PlumeSource extends LatLon {
  label: string;
}

export const IAAAP_SOURCE: PlumeSource = {
  lat: 40.83,
  lon: -91.28,
  label: 'IAAAP · Middletown, IA',
};

/** The release and all plume ETAs are reported in the source's timezone. */
export const IAAAP_TIME_ZONE = 'America/Chicago';

/** 68 drums, about 9,500 lb of degraded lead azide (Army / EPA filings). */
export const IAAAP_LEAD_AZIDE_LB = 9500;
export const IAAAP_LEAD_AZIDE_KG = IAAAP_LEAD_AZIDE_LB * 0.45359237;
/** Pb fraction of Pb(N3)2: 207.2 / 291.24 = 0.7114. */
export const IAAAP_LEAD_FRACTION = 207.2 / 291.24;
export const IAAAP_LEAD_KG = IAAAP_LEAD_AZIDE_KG * IAAAP_LEAD_FRACTION;

/**
 * Wed 25 Nov 2026, 09:00 CST (15:00 UTC) — detonation confirmed on the day
 * (Army statement, CNN live coverage) and consistent with the first EPA
 * monitor hits and the 040-050° ASOS winds through the release window.
 */
export const PLUME_RELEASE_MS = Date.UTC(2026, 10, 25, 15, 0);
export const PLUME_MAX_H = 168;
export const PLUME_WAYPOINT_HOURS = [6, 12, 24, 48, 72, 120, 168] as const;
export const PLUME_DAY_HOURS = [24, 48, 72, 120, 168] as const;
export const PLUME_COLOR = '#f472b6';
const HOUR = 3_600_000;

const SOURCE_TZ_PARTS = new Intl.DateTimeFormat('en-US', {
  timeZone: IAAAP_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

function partsInSourceTz(ms: number) {
  const parts = SOURCE_TZ_PARTS.formatToParts(new Date(ms));
  const get = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === type)?.value);
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour'),
    minute: get('minute'),
    second: get('second'),
  };
}

/** Epoch ms for a wall-clock hour today in Iowa (America/Chicago), e.g. 9 -> 9:00 AM CT today. */
export function todaySourceHourMs(hourInTz = 9, nowMs = Date.now()): number {
  const today = partsInSourceTz(nowMs);
  const guess = Date.UTC(today.year, today.month - 1, today.day, hourInTz, 0, 0);
  const p = partsInSourceTz(guess);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return guess - (asUtc - guess);
}

/** Nearest whole hour to `nowMs`. */
export function roundHourMs(nowMs = Date.now()): number {
  return Math.round(nowMs / HOUR) * HOUR;
}

export interface PlumeWaypoint extends TrackPoint {
  state: string | null;
  distanceKm: number;
  bearing: number;
  /** Radius containing 90% of the airborne mass at this hour, km. */
  spreadKm: number;
}

export type PlumeDayPoint = PlumeWaypoint;

export interface PlumeStats {
  totalLeadKg: number;
  initialAirborneKg: number;
  airborneKg: number;
  depositedKg: number;
  /** Part of depositedKg washed out by precipitation. */
  wetDepositedKg: number;
  /** Part of wetDepositedKg scavenged by falling snow (held in the snowpack until melt). */
  snowDepositedKg: number;
  retainedKg: number;
  airbornePct: number;
  depositedPct: number;
  p90Km: number;
  maxKm: number;
  maxDepositionGm2: number;
  phase: PlumePhase;
  /** Mass-weighted 10th-percentile height of the airborne particles, m. */
  p10AltM: number;
  /** Mass-weighted median height of the airborne particles, m. */
  medianAltM: number;
  /** Mass-weighted 90th-percentile ceiling of the airborne particles, m. */
  p90AltM: number;
  /** Mixing-lid height H at the plume centroid, m. */
  blhM: number | null;
  /** Pasquill-Gifford stability class at the plume centroid (D when unknown). */
  stability: StabilityClass;
  /** Peak breathing-zone (0-50 m) air concentration, ug/m3. */
  breathingPeakUgM3: number;
  /** Peak breathing-zone concentration / EPA lead NAAQS (0.15 ug/m3), screening only. */
  breathingNaaqsRatio: number;
  /** Release-profile one-liner (e.g. blast cloud cap), or null for the legacy vent split. */
  releaseSummary: string | null;
  /** Release mode used, or null for the legacy vent split. */
  releaseMode: ReleaseMode | null;
  /** Stabilised cloud cap / plume top at release, m, or null for the legacy vent split. */
  releaseCapM: number | null;
  /** Material / particulate filter the run used (`pb` when omitted). */
  material: PlumeMaterialId;
  /** Short material label for titles (`Pb`, `DU`, `Metals`, `RDX/Soot`, `Gas`). */
  materialShort: string;
  /** True for the legacy-site screens that are not confirmed for this release. */
  materialHypothetical: boolean;
  /** Breathing-zone reference for the material, ug/m3, and its label. */
  benchmarkUgM3: number;
  benchmarkLabel: string;
  /** Peak breathing-zone concentration / the material's reference (screening only). */
  breathingBenchmarkRatio: number;
}

/** Plain-language label for a Pasquill-Gifford stability class. */
export const STABILITY_LABEL: Record<StabilityClass, string> = {
  A: 'Very unstable · strong sun',
  B: 'Unstable · daytime mixing',
  C: 'Daytime mixing',
  D: 'Neutral',
  E: 'Stable night',
  F: 'Very stable night',
};

/** Nominal height above ground of each map wind level, metres. */
export const LEVEL_ALTITUDE_M: Record<LevelKey, number> = {
  '10m': 10,
  '80m': 80,
  '850': 1500,
  '500': 5500,
  '250': 10400,
};

export interface PlumeSteering {
  /** Wind levels that actually push the plume, e.g. `10M–80M–850`. */
  label: string;
  /** Best single map level to watch the plume's steering wind on. */
  recommendedLevel: LevelKey;
  /** Ceiling the summary is based on (the P90 height), m. */
  maxAltM: number;
}

/**
 * Which wind levels steer the plume, from its mass-weighted P90 ceiling and
 * median height. The dispersion model blends between the same nominal level
 * heights, so this is the honest "which wind layer matters" answer.
 */
export function plumeSteeringSummary(p90AltM: number, medianAltM: number): PlumeSteering {
  const p90 = Number.isFinite(p90AltM) ? Math.max(0, p90AltM) : 0;
  const med = Number.isFinite(medianAltM) ? Math.max(0, medianAltM) : 0;
  const s = (k: LevelKey) => LEVEL_INFO[k].short;
  if (p90 <= 150) return { label: `${s('10m')}–${s('80m')}`, recommendedLevel: '80m', maxAltM: p90 };
  if (p90 <= 2200) {
    return {
      label: `${s('10m')}–${s('80m')}–${s('850')}`,
      recommendedLevel: med >= 450 ? '850' : '80m',
      maxAltM: p90,
    };
  }
  if (p90 <= 6500) return { label: `${s('850')}–${s('500')}`, recommendedLevel: '850', maxAltM: p90 };
  return { label: `${s('500')}–${s('250')}`, recommendedLevel: '500', maxAltM: p90 };
}

/**
 * True when the map's wind level sits far above the plume ceiling (more than
 * double it and more than 1.5 km over it), so those winds are not moving it.
 */
export function isMapLevelAbovePlume(level: LevelKey, p90AltM: number): boolean {
  const p90 = Number.isFinite(p90AltM) ? Math.max(0, p90AltM) : 0;
  return LEVEL_ALTITUDE_M[level] > Math.max(p90 * 2, p90 + 1500);
}

export interface PlumeLayerState {
  track: GeoJSON.FeatureCollection;
  cloud: GeoJSON.FeatureCollection;
  deposition: GeoJSON.FeatureCollection;
  /** Observation anchors plus their model-to-observed links. */
  anchors: GeoJSON.FeatureCollection;
  pos: TrackPoint | null;
  state: string | null;
  spreadKm: number;
  source: LatLon & { label: string };
  waypoints: PlumeWaypoint[];
  stats: PlumeStats;
  /** Draw the airborne aerosol cloud cells. */
  showCloud: boolean;
  /** Draw the cumulative ground-deposition cells. */
  showDeposit: boolean;
  /** ECMWF / GEM centroid tracks and day dots (`buildEnsembleGeoJson`). */
  ensemble?: GeoJSON.FeatureCollection | null;
  /** Draw the ECMWF + GEM tracks. */
  showEnsemble?: boolean;
  /** All-5-materials comparison overlay (`buildCompareMaterialsGeoJson`). When set, replaces single-material cloud/deposit/track/pos. */
  compareMaterials?: GeoJSON.FeatureCollection | null;
}

export interface CompareMaterialLayerInput {
  material: PlumeMaterialId;
  short: string;
  color: string;
  cloud: GeoJSON.FeatureCollection;
  deposition: GeoJSON.FeatureCollection;
  track: TrackPoint[];
  pos: TrackPoint | null;
  /**
   * Mass that material actually released (`DispersionResult.initialAirborneKg`).
   * When every item has it, cloud and fallout opacity share ONE scale across
   * all five materials, in share-of-release per cell, instead of each material
   * being stretched to its own peak (which made a gas's trace dry fallout look
   * as heavy as DU's near-source drop).
   */
  releasedKg?: number;
}

/** Log-scaled 0..1 position of `v` under `max` over `decades` decades. */
function decadeRel(v: number, max: number, decades: number): number {
  return max > 0 && v > 0 ? Math.max(0, Math.min(1, 1 + Math.log10(v / max) / decades)) : 0;
}

/**
 * Combine all 5 material filters into a single colour-coded GeoJSON overlay
 * (ordered lightest/widest first -> heaviest/tightest DU on top so concentric
 * fallout & drift bands stay visible together).
 */
export function buildCompareMaterialsGeoJson(
  items: readonly CompareMaterialLayerInput[],
  opts: { showCloud: boolean; showDeposit: boolean },
): GeoJSON.FeatureCollection {
  const features: GeoJSON.Feature[] = [];
  const shared = items.length > 0 && items.every((it) => typeof it.releasedKg === 'number' && it.releasedKg > 0);
  const share = (item: CompareMaterialLayerInput, x: unknown) => {
    const v = Number(x);
    return Number.isFinite(v) && v > 0 ? v / (item.releasedKg as number) : 0;
  };
  let maxDep = 0;
  let maxCloud = 0;
  if (shared) {
    for (const item of items) {
      for (const f of item.deposition.features) maxDep = Math.max(maxDep, share(item, f.properties?.loadGm2));
      for (const f of item.cloud.features) maxCloud = Math.max(maxCloud, share(item, f.properties?.massKg));
    }
  }
  if (opts.showDeposit) {
    for (const item of items) {
      for (const f of item.deposition.features) {
        features.push({
          type: 'Feature',
          geometry: f.geometry,
          properties: {
            kind: 'compare-deposit',
            material: item.material,
            color: item.color,
            rel: shared
              ? decadeRel(share(item, f.properties?.loadGm2), maxDep, DEPOSITION_DECADES)
              : Number(f.properties?.rel ?? 0),
          },
        });
      }
    }
  }
  if (opts.showCloud) {
    for (const item of items) {
      for (const f of item.cloud.features) {
        features.push({
          type: 'Feature',
          geometry: f.geometry,
          properties: {
            kind: 'compare-cloud',
            material: item.material,
            color: item.color,
            rel: shared ? decadeRel(share(item, f.properties?.massKg), maxCloud, CLOUD_DECADES) : Number(f.properties?.rel ?? 0),
          },
        });
      }
    }
  }
  for (const item of items) {
    if (item.track.length >= 2) {
      features.push({
        type: 'Feature',
        properties: {
          kind: 'compare-track',
          material: item.material,
          color: item.color,
        },
        geometry: {
          type: 'LineString',
          coordinates: item.track.map((pt) => [pt.lon, pt.lat]),
        },
      });
    }
  }
  for (const item of items) {
    if (item.pos) {
      features.push({
        type: 'Feature',
        properties: {
          kind: 'compare-pos',
          material: item.material,
          label: item.short,
          color: item.color,
        },
        geometry: {
          type: 'Point',
          coordinates: [item.pos.lon, item.pos.lat],
        },
      });
    }
  }
  return { type: 'FeatureCollection', features };
}

function pointInRing(lon: number, lat: number, ring: number[][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function polygonContains(lon: number, lat: number, rings: number[][][]): boolean {
  if (!rings.length || !pointInRing(lon, lat, rings[0])) return false;
  for (let i = 1; i < rings.length; i++) if (pointInRing(lon, lat, rings[i])) return false;
  return true;
}

function geometryContains(geom: GeoJSON.Geometry, lon: number, lat: number): boolean {
  if (geom.type === 'Polygon') return polygonContains(lon, lat, geom.coordinates as number[][][]);
  if (geom.type === 'MultiPolygon') {
    return (geom.coordinates as number[][][][]).some((poly) => polygonContains(lon, lat, poly));
  }
  return false;
}

/** State containing the point, or null when the point is outside the collection. */
export function stateAt(lat: number, lon: number, states: StatesCollection | null): string | null {
  if (!states) return null;
  for (const f of states.features) {
    const name = f.properties?.name;
    if (name && f.geometry && geometryContains(f.geometry, lon, lat)) return name;
  }
  return null;
}

function collectCoords(geom: GeoJSON.Geometry, out: number[][]): void {
  if (geom.type === 'Polygon') {
    for (const ring of geom.coordinates) for (const p of ring) out.push(p as number[]);
  } else if (geom.type === 'MultiPolygon') {
    for (const poly of geom.coordinates) for (const ring of poly) for (const p of ring) out.push(p as number[]);
  }
}

function geometryCenter(geom: GeoJSON.Geometry): LatLon | null {
  const pts: number[][] = [];
  collectCoords(geom, pts);
  if (!pts.length) return null;
  let minLon = Infinity;
  let maxLon = -Infinity;
  let minLat = Infinity;
  let maxLat = -Infinity;
  for (const [lon, lat] of pts) {
    minLon = Math.min(minLon, lon);
    maxLon = Math.max(maxLon, lon);
    minLat = Math.min(minLat, lat);
    maxLat = Math.max(maxLat, lat);
  }
  return { lat: (minLat + maxLat) / 2, lon: (minLon + maxLon) / 2 };
}

/**
 * How far a plume centroid may sit outside every state boundary before a
 * "nearest state" label stops being meaningful. Measured centre-to-point, so
 * this only rescues points just off a border; naming a state hundreds of km
 * away (Alaska for an Arctic drift, say) is worse than saying nothing.
 */
const NEAREST_STATE_MAX_KM = 300;

/**
 * State containing the point. Points outside every state boundary fall back
 * to the nearest state centre only when it is close enough to be meaningful.
 */
export function nearestStateName(lat: number, lon: number, states: StatesCollection | null): string | null {
  if (!states) return null;
  const inside = stateAt(lat, lon, states);
  if (inside) return inside;
  let best: string | null = null;
  let bestD = Infinity;
  for (const f of states.features) {
    const name = f.properties?.name;
    if (!name || !f.geometry) continue;
    const c = geometryCenter(f.geometry);
    if (!c) continue;
    const d = distanceM({ lat, lon }, c);
    if (d < bestD) {
      bestD = d;
      best = name;
    }
  }
  return bestD / 1000 <= NEAREST_STATE_MAX_KM ? best : null;
}

// Coarse land outlines (lon, lat) for the neighbours a 7-day drift can reach.
// They follow the US border closely enough (49th parallel, mid-Great Lakes,
// St. Lawrence, Rio Grande) that a point inside a US state is always caught
// by the state lookup first; elsewhere they only separate land from open sea.
const CANADA_RING: number[][] = [
  [-123.3, 49.0], [-95.15, 49.0], [-95.15, 49.38], [-89.6, 48.0], [-84.6, 46.5], [-82.4, 45.3],
  [-82.4, 43.0], [-83.1, 42.3], [-82.7, 41.7], [-79.0, 42.5], [-79.1, 43.4], [-76.4, 44.1],
  [-74.7, 45.0], [-71.5, 45.0], [-70.0, 46.6], [-69.2, 47.45], [-67.8, 47.1], [-67.8, 45.7],
  [-67.0, 44.8], [-65.6, 43.4], [-60.0, 45.6], [-59.6, 47.6], [-52.6, 46.6], [-52.6, 49.8],
  [-55.6, 52.0], [-61.0, 56.0], [-64.6, 60.3], [-70.0, 66.0], [-75.0, 75.0], [-90.0, 83.5],
  [-141.0, 83.5], [-141.0, 69.6], [-141.0, 60.3], [-137.5, 59.0], [-133.4, 58.4], [-130.0, 55.9],
  [-130.6, 54.7], [-133.2, 54.2], [-128.5, 50.8], [-125.5, 48.4], [-123.3, 48.3], [-123.3, 49.0],
];
const MEXICO_RING: number[][] = [
  [-117.12, 32.53], [-114.72, 32.72], [-111.07, 31.33], [-108.21, 31.33], [-108.21, 31.78],
  [-106.5, 31.78], [-104.5, 29.6], [-103.1, 29.0], [-101.4, 29.8], [-99.5, 27.5], [-97.15, 25.95],
  [-97.6, 24.0], [-97.8, 22.3], [-96.1, 19.2], [-94.5, 18.1], [-92.0, 18.6], [-90.7, 19.6],
  [-90.4, 21.1], [-87.0, 21.6], [-86.8, 20.5], [-87.5, 18.2], [-88.3, 18.5], [-89.15, 17.8],
  [-91.4, 17.25], [-90.4, 16.1], [-92.2, 14.5], [-93.8, 16.0], [-96.5, 15.7], [-99.9, 16.8],
  [-102.2, 17.9], [-105.6, 20.4], [-109.9, 22.9], [-112.2, 24.6], [-115.1, 27.85],
  [-115.9, 30.0], [-116.6, 31.85], [-117.12, 32.53],
];

/** `Canada` / `Mexico` for a point on (or just off) their land, otherwise null. */
export function neighbourCountry(lat: number, lon: number): 'Canada' | 'Mexico' | null {
  if (pointInRing(lon, lat, CANADA_RING)) return 'Canada';
  if (pointInRing(lon, lat, MEXICO_RING)) return 'Mexico';
  return null;
}

/**
 * Display label for a plume point: the containing state, Canada or Mexico
 * over their land, a genuinely adjacent state just off the US coast, and
 * otherwise `Offshore` (open Atlantic, Pacific or Gulf of Mexico). This keeps
 * the HUD from naming a state the plume is nowhere near.
 */
export function stateLabel(lat: number, lon: number, states: StatesCollection | null): string | null {
  if (!states) return null;
  return stateAt(lat, lon, states) ?? neighbourCountry(lat, lon) ?? nearestStateName(lat, lon, states) ?? 'Offshore';
}

/**
 * Honest 1-sigma position error from wind error alone, km: a ~1 m/s synoptic
 * wind bias integrates to 3.6 km per hour of drift. It grows linearly with
 * lead time and is independent of the P90 spread, which only measures
 * turbulent dilution around a perfectly known wind.
 */
export function windUncertaintyKm(leadH: number): number {
  return 3.6 * Math.max(0, leadH);
}

function cellRing(lat: number, lon: number, cellDeg: number): [number, number][] {
  const h = cellDeg / 2;
  return [
    [lon - h, lat - h],
    [lon + h, lat - h],
    [lon + h, lat + h],
    [lon - h, lat + h],
    [lon - h, lat - h],
  ];
}

/** Airborne mass grid. Each cell is one 0.1 degree square. */
export function buildPlumeCloudFeature(snapshot: DispersionSnapshot, cellDeg = 0.1): GeoJSON.FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: cloudCells(snapshot, cellDeg).map((c) => ({
      type: 'Feature',
      properties: { kind: 'cloud', rel: c.rel, massKg: c.massKg, count: c.count },
      geometry: { type: 'Polygon', coordinates: [cellRing(c.lat, c.lon, cellDeg)] },
    })),
  };
}

/** Decades below the peak load that the deposition colour ramp spans. */
export const DEPOSITION_DECADES = 4;

/**
 * Cumulative dry deposition grid. `rel` is log-scaled relative to the peak
 * cell over DEPOSITION_DECADES decades (1 = peak, 0 = 10^-4 of peak or less),
 * because loads span orders of magnitude between the source and the far tail.
 */
export function buildPlumeDepositionFeature(cells: readonly DepositionCell[], cellDeg = 0.1): GeoJSON.FeatureCollection {
  const max = maxDepositionLoad(cells);
  const relOf = (load: number) =>
    max > 0 && load > 0 ? Math.max(0, Math.min(1, 1 + Math.log10(load / max) / DEPOSITION_DECADES)) : 0;
  return {
    type: 'FeatureCollection',
    features: cells.map((c) => ({
      type: 'Feature',
      properties: {
        kind: 'deposit',
        rel: relOf(c.loadGm2),
        loadGm2: c.loadGm2,
        massKg: c.massKg,
      },
      geometry: { type: 'Polygon', coordinates: [cellRing(c.lat, c.lon, cellDeg)] },
    })),
  };
}

/**
 * Mass-centroid path. When `splitAtMs` falls inside the track's span, splits
 * into `track-past` (solid history up to now) and `track` (dashed forecast ahead).
 */
export function buildPlumeTrackFeatures(track: TrackPoint[], splitAtMs?: number): GeoJSON.FeatureCollection {
  if (track.length < 2) return { type: 'FeatureCollection', features: [] };
  const t0 = track[0].t;
  const tEnd = track[track.length - 1].t;
  if (splitAtMs === undefined || splitAtMs <= t0) {
    return {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { kind: 'track' },
          geometry: { type: 'LineString', coordinates: track.map((p) => [p.lon, p.lat]) },
        },
      ],
    };
  }
  if (splitAtMs >= tEnd) {
    return {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { kind: 'track-past' },
          geometry: { type: 'LineString', coordinates: track.map((p) => [p.lon, p.lat]) },
        },
      ],
    };
  }
  const mid = positionAt(track, splitAtMs);
  const pastCoords: [number, number][] = track.filter((p) => p.t < splitAtMs).map((p) => [p.lon, p.lat]);
  const fwdCoords: [number, number][] = [];
  if (mid) {
    pastCoords.push([mid.lon, mid.lat]);
    fwdCoords.push([mid.lon, mid.lat]);
  }
  for (const p of track) {
    if (p.t > splitAtMs) fwdCoords.push([p.lon, p.lat]);
  }
  const features: GeoJSON.Feature[] = [];
  if (pastCoords.length >= 2) {
    features.push({
      type: 'Feature',
      properties: { kind: 'track-past' },
      geometry: { type: 'LineString', coordinates: pastCoords },
    });
  }
  if (fwdCoords.length >= 2) {
    features.push({
      type: 'Feature',
      properties: { kind: 'track' },
      geometry: { type: 'LineString', coordinates: fwdCoords },
    });
  }
  return { type: 'FeatureCollection', features };
}

/** One reconciled observation, as the map draws it. */
export interface PlumeAnchorMark {
  kind: 'alert' | 'radar';
  hour: number;
  label: string;
  /** Observed centroid. */
  obs: LatLon;
  /** Where the model had the plume, the disagreement being drawn. */
  model: LatLon;
  /** Model-to-observation distance, km, before weighting. */
  obsKm: number;
  /** Displacement the model actually applied, km. */
  km: number;
}

export const PLUME_ANCHOR_COLOR: Record<PlumeAnchorMark['kind'], string> = {
  radar: '#22d3ee',
  alert: '#fbbf24',
};

/**
 * Observation anchors and the model-to-observation links, for the neon
 * evidence layer: a ring at the observed centroid, a hairline back to the
 * model position it corrected.
 */
export function buildPlumeAnchorFeatures(marks: PlumeAnchorMark[]): GeoJSON.FeatureCollection {
  const features: GeoJSON.Feature[] = [];
  for (const m of marks) {
    const color = PLUME_ANCHOR_COLOR[m.kind];
    features.push({
      type: 'Feature',
      properties: { kind: 'obs-link', color, km: m.km, label: m.label },
      geometry: { type: 'LineString', coordinates: [[m.model.lon, m.model.lat], [m.obs.lon, m.obs.lat]] },
    });
    features.push({
      type: 'Feature',
      properties: { kind: 'obs-anchor', color, hour: m.hour, km: m.km, obsKm: m.obsKm, label: m.label },
      geometry: { type: 'Point', coordinates: [m.obs.lon, m.obs.lat] },
    });
  }
  return { type: 'FeatureCollection', features };
}

/** Whole hours elapsed since `startMs` clamped to [0, PLUME_MAX_H], or null if outside the 7-day window. */
export function elapsedPlumeHour(startMs: number, nowMs = Date.now()): number | null {
  const h = (nowMs - startMs) / HOUR;
  if (h < 0 || h > PLUME_MAX_H) return null;
  return Math.max(0, Math.min(PLUME_MAX_H, Math.round(h)));
}

export function buildPlumePositionFeature(center: LatLon): GeoJSON.FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        properties: { kind: 'pos' },
        geometry: { type: 'Point', coordinates: [center.lon, center.lat] },
      },
    ],
  };
}

export function plumeWaypointAt(
  track: TrackPoint[],
  leadH: number,
  states: StatesCollection | null,
  spreadKm = 0,
  source: LatLon = IAAAP_SOURCE,
): PlumeWaypoint | null {
  const p = positionAt(track, track[0].t + leadH * HOUR);
  if (!p) return null;
  return {
    ...p,
    leadH,
    state: stateLabel(p.lat, p.lon, states),
    distanceKm: distanceM(source, p) / 1000,
    bearing: bearingDeg(source, p),
    spreadKm,
  };
}

export function buildPlumeWaypoints(
  track: TrackPoint[],
  states: StatesCollection | null,
  spreadAt: (hour: number) => number = () => 0,
  source: LatLon = IAAAP_SOURCE,
): PlumeWaypoint[] {
  return PLUME_WAYPOINT_HOURS.map((h) => plumeWaypointAt(track, h, states, spreadAt(h), source)).filter(
    (p): p is PlumeWaypoint => !!p,
  );
}

export function buildPlumeDaySeries(
  track: TrackPoint[],
  states: StatesCollection | null,
  spreadAt: (hour: number) => number = () => 0,
  source: LatLon = IAAAP_SOURCE,
): PlumeDayPoint[] {
  return PLUME_DAY_HOURS.map((h) => plumeWaypointAt(track, h, states, spreadAt(h), source)).filter(
    (p): p is PlumeDayPoint => !!p,
  );
}

/** Current-hour summary for the HUD. */
export function buildPlumeStats(
  result: DispersionResult,
  hour: number,
  cells: readonly DepositionCell[] = depositionCells(result, hour),
): PlumeStats {
  const snap = result.snapshots[Math.min(Math.max(0, hour), result.snapshots.length - 1)];
  const mat = plumeMaterial(result.params.material);
  const peakUgM3 = snap.breathing?.peakUgM3 ?? 0;
  return {
    totalLeadKg: result.leadMassKg,
    initialAirborneKg: result.initialAirborneKg,
    airborneKg: snap.airborneKg,
    depositedKg: snap.depositedKg,
    wetDepositedKg: snap.wetDepositedKg ?? 0,
    snowDepositedKg: snap.snowDepositedKg ?? 0,
    retainedKg: result.retainedKg,
    airbornePct: result.initialAirborneKg > 0 ? (snap.airborneKg / result.initialAirborneKg) * 100 : 0,
    depositedPct: result.initialAirborneKg > 0 ? (snap.depositedKg / result.initialAirborneKg) * 100 : 0,
    p90Km: snap.p90Km,
    maxKm: snap.maxKm,
    maxDepositionGm2: maxDepositionLoad(cells),
    phase: snap.phase,
    p10AltM: snap.p10AltM ?? 0,
    medianAltM: snap.medianAltM ?? 0,
    p90AltM: snap.p90AltM ?? 0,
    blhM: snap.blhM ?? null,
    stability: snap.stability ?? 'D',
    breathingPeakUgM3: snap.breathing?.peakUgM3 ?? 0,
    breathingNaaqsRatio: snap.breathing?.naaqsRatio ?? 0,
    releaseSummary: result.releaseProfile?.summary ?? null,
    releaseMode: result.releaseProfile?.mode ?? null,
    releaseCapM: result.releaseProfile?.capM ?? null,
    material: mat.id,
    materialShort: mat.short,
    materialHypothetical: mat.status !== 'confirmed',
    benchmarkUgM3: mat.benchmarkUgM3,
    benchmarkLabel: mat.benchmarkLabel,
    breathingBenchmarkRatio: mat.benchmarkUgM3 > 0 ? peakUgM3 / mat.benchmarkUgM3 : 0,
  };
}
