// Browser fetchers for every keyless public feed. Each throws on failure so
// callers can fall back to another feed instead of showing an empty map.
import {
  buildGfsUrlForPoints,
  chunkGridPoints,
  CONUS_GRID,
  conusAxes,
  PLUME_GFS_HOURLY,
  parseGfsResponse,
  plumeAxes,
  sameGfsCycle,
  trimGfsRaw,
  type GfsUrlOptions,
} from '../lib/openMeteo';
import { microAxes, type WindGrid } from '../lib/grid';
import { distanceM, type LatLon } from '../lib/geo';
import {
  buildEnsembleUrl,
  ensembleAxes,
  ensembleMicroAxes,
  parseEnsembleResponse,
  type ExtraEnsembleModelId,
} from '../lib/ensemble';
import { iemAsosUrl, parseIemAsosCurrents, type AsosWindObs } from '../lib/asosWinds';
import { IAAAP_SOURCE, PLUME_MAX_H } from '../lib/plume';
import {
  cachedJsonFetch,
  fetchMetNorwayBackupGrid,
  fetchMetNorwayPointGrid,
  hasCacheEntry,
  loadPlumeArchive,
  plumeArchiveKey,
  plumeArchiveWindow,
  PLUME_ARCHIVE_TTL_MS,
  savePlumeArchive,
  type PlumeSavedObs,
} from '../lib/windCache';
import { classifyAlert, mergeZoneGeometries, type NwsFeature, type NwsGeometry } from '../lib/nws';
import { parseAirFireGeoJson, slimAirFireGeoJson, type AqNetwork, type AqStation } from '../lib/airQuality';
import type { StyleSpecification } from 'maplibre-gl';

export const BASEMAP_STYLE = 'https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json';
/** 5° lat/lon graticule over North America, generated locally (no network). */
function graticule(): GeoJSON.FeatureCollection {
  const features: GeoJSON.Feature[] = [];
  for (let lon = -170; lon <= -40; lon += 5) {
    features.push({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [[lon, 5], [lon, 75]] } });
  }
  for (let lat = 5; lat <= 75; lat += 5) {
    const coords: [number, number][] = [];
    for (let lon = -170; lon <= -40; lon += 5) coords.push([lon, lat]);
    features.push({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: coords } });
  }
  return { type: 'FeatureCollection', features };
}

/**
 * Fully offline basemap used when the CARTO style cannot be loaded: a dark
 * background plus a lat/lon graticule. No glyphs, sprites or tiles, so it can
 * never fail; radar, alerts, tracks and wind particles render on top of it.
 */
export const FALLBACK_STYLE: StyleSpecification = {
  version: 8,
  name: 'StormEye fallback',
  sources: {
    graticule: { type: 'geojson', data: graticule() },
  },
  layers: [
    { id: 'fallback-bg', type: 'background', paint: { 'background-color': '#0b111c' } },
    {
      id: 'fallback-graticule',
      type: 'line',
      source: 'graticule',
      paint: { 'line-color': '#1e2a3d', 'line-width': 1, 'line-dasharray': [2, 3] },
    },
  ],
};

export const RAINVIEWER_INDEX = 'https://api.rainviewer.com/public/weather-maps.json';
export const NWS_ALERTS = 'https://api.weather.gov/alerts/active?status=actual&message_type=alert';
export const SPC_DAY1 = 'https://www.spc.noaa.gov/products/outlook/day1otlk_cat.nolyr.geojson';
export const GEOCODE = 'https://geocoding-api.open-meteo.com/v1/search';
/** USFS AirFire / EPA Fire & Smoke Map public exports (keyless, CORS `*`). */
export const AIRFIRE_ORIGIN = 'https://airfire-data-exports.s3.us-west-2.amazonaws.com';
export const AQ_FEEDS: Record<AqNetwork, string> = {
  airnow: `${AIRFIRE_ORIGIN}/monitoring/v2/latest/geojson/fasm_airnow_PM2.5_latest.geojson`,
  clarity: `${AIRFIRE_ORIGIN}/sensors/v3/PM2.5/latest/geojson/fasm_clarity_PM2.5_latest.geojson`,
};
/** The exports update hourly; a 10 min local cache keeps reloads from refetching ~1.5 MB. */
export const AQ_FRESH_MS = 10 * 60_000;

async function getJson<T>(url: string, init: RequestInit = {}, timeoutMs = 25_000): Promise<T> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  const outer = init.signal;
  outer?.addEventListener('abort', () => ctl.abort(), { once: true });
  try {
    const res = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer', ...init, signal: ctl.signal });
    if (!res.ok) {
      let reason = '';
      try {
        const body = await res.json();
        reason = body?.reason || body?.detail || body?.title || '';
      } catch {
        /* ignore */
      }
      throw new Error(`HTTP ${res.status}${reason ? ` – ${reason}` : ''}`);
    }
    return (await res.json()) as T;
  } catch (e) {
    if ((e as Error).name === 'AbortError') {
      throw new Error(outer?.aborted ? 'aborted' : `timed out after ${Math.round(timeoutMs / 1000)}s`);
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

export interface GridFetchMeta {
  grid: WindGrid;
  note?: string;
}

// GFS publishes four cycles a day (00/06/12/18Z) and Open-Meteo bills every
// location in a multi-point request against a 10k calls/day free tier, so the
// quota rule is: never pay twice for the same run.
// The 77-node HUD grid keeps a 1 h TTL because the timeline needs a rolling
// -2 h .. +24 h window; a 10-day plume cube (168 h past, 240 h forecast) is
// insensitive to a few hours and is held for exactly one GFS cycle.
const GFS_FRESH_MS = 60 * 60_000;
const PLUME_FRESH_MS = 3 * 3_600_000;
/** Cycle-aligned freshness: a cached cube lives until the next GFS run lands. */
const plumeCycleFresh = (savedAt: number, now: number) => sameGfsCycle(savedAt, now);
const GFS_CHUNK_POINTS = 50;
const GFS_CHUNK_CONCURRENCY = 2;
/** Shared app-wide Open-Meteo concurrency cap so HUD + plume + micro never burst 10+ requests at once. */
const PLUME_CHUNK_CONCURRENCY = 2;
const OM_MAX_INFLIGHT = 2;
const HOUR_MS = 3_600_000;

let omInflight = 0;
const omWaiters: (() => void)[] = [];

async function withOpenMeteoSlot<T>(fn: () => Promise<T>, priority = false): Promise<T> {
  if (omInflight >= OM_MAX_INFLIGHT) {
    await new Promise<void>((resolve) => {
      if (priority) omWaiters.unshift(resolve);
      else omWaiters.push(resolve);
    });
  }
  omInflight++;
  try {
    return await fn();
  } finally {
    omInflight--;
    const wake = omWaiters.shift();
    if (wake) wake();
  }
}

/**
 * Fetch an Open-Meteo GFS grid in chunks (<= 50 points each), gated by a
 * single app-wide concurrency pool so simultaneous HUD, plume and micro-grid
 * cold loads never trip Open-Meteo's per-second burst 429 limit.
 */
async function fetchGfsChunked(
  lats: number[],
  lons: number[],
  opts: GfsUrlOptions = {},
  timeoutMs = 20_000,
  concurrency = GFS_CHUNK_CONCURRENCY,
  priority = false,
): Promise<unknown[]> {
  const chunks = chunkGridPoints(lats, lons, GFS_CHUNK_POINTS);
  const parts: unknown[][] = new Array(chunks.length);
  let next = 0;

  const fetchOne = async (pts: { lat: number; lon: number }[]): Promise<unknown[]> => {
    const url = buildGfsUrlForPoints(pts, opts);
    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const raw = await withOpenMeteoSlot(() => getJson<unknown>(url, {}, timeoutMs), priority);
        return Array.isArray(raw) ? raw : [raw];
      } catch (e) {
        lastErr = e;
        const msg = (e as Error).message || '';
        // Never retry aborts or hard hourly/daily quota exhaustion; allow one
        // brief backoff for transient per-second burst 429s.
        if (msg === 'aborted' || /hourly|daily/i.test(msg)) throw e;
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, msg.includes('HTTP 429') ? 1400 : 450));
        }
      }
    }
    throw lastErr;
  };

  const worker = async () => {
    while (next < chunks.length) {
      const idx = next++;
      parts[idx] = await fetchOne(chunks[idx]);
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, chunks.length) }, worker));
  return parts.flat();
}

export async function fetchNationalGrid(signal?: AbortSignal, force = false): Promise<GridFetchMeta> {
  const { lats, lons } = conusAxes();
  try {
    const res = await cachedJsonFetch(
      'gfs:conus:24h',
      () => fetchGfsChunked(lats, lons, {}, 20_000, GFS_CHUNK_CONCURRENCY, true),
      (raw: unknown) => parseGfsResponse(raw, lats, lons),
      { freshTtlMs: GFS_FRESH_MS, force, signal },
    );
    return {
      grid: res.value,
      note: res.fromCache === 'stale' ? 'cached forecast (rate-limit shield)' : res.fromCache === 'fresh' ? 'cached' : undefined,
    };
  } catch (err) {
    if (signal?.aborted) throw err;
    // Cold-cache failover: pull a live 7x5 CONUS forecast grid from MET Norway (CORS *, keyless).
    const backup = await fetchMetNorwayBackupGrid(
      { south: CONUS_GRID.south, north: CONUS_GRID.north, ny: 5, west: CONUS_GRID.west, east: CONUS_GRID.east, nx: 7 },
      signal,
    );
    return { grid: backup, note: 'MET backup feed' };
  }
}

/**
 * 10-day North-America wind grid for the 7-day plume drift, plus a 7x7
 * source-centred micro-grid. The national grid resolves the synoptic flow;
 * the micro-grid keeps the first ~150 km from being interpolated across a
 * 300 km cell.
 */
export interface PlumeGridBundle {
  grid: WindGrid;
  micro: WindGrid | null;
  note?: string;
  /** Served from the release-day archive because the live window no longer covers the release. */
  archived?: boolean;
  /** Observations frozen into that archive during the live week (archived bundles only). */
  savedObs?: PlumeSavedObs | null;
}

/** MET Norway steps to keep for the plume backup (~60 hourly + 6-hourly to day 9). */
const PLUME_MET_STEPS = 120;

export async function fetchPlumeGrid(
  signal?: AbortSignal,
  force = false,
  source: LatLon = IAAAP_SOURCE,
  releaseMs?: number,
): Promise<PlumeGridBundle> {
  // 18 x 11 = 198 nodes over North America (14-60N, 134-50W), 168h past + 168h
  // future (14.0 days -> 1x Open-Meteo day weight), 16 hourly variables (1.6x
  // weight): 317 cube + 40 micro + 108 HUD (77 x 1.4) = 465 weighted calls on a
  // cold `?plume=1` load, under Open-Meteo's 600/min cap (ECMWF + GEM on demand).
  const { lats, lons } = plumeAxes();
  const pastHours = 168;
  const forecastHours = 168;
  // `wind5lpvs` = 5 wind levels + PBL + precipitation + radiation / cloud /
  // 850 hPa vertical velocity + snowfall; `na14-60` = the North America box.
  // Older CONUS-only / no-precip / no-stability / no-snow cubes are never served.
  const windowKey = `${pastHours}p${forecastHours}f:wind5lpvs:na14-60`;
  const plumeOpts: GfsUrlOptions = { pastHours, forecastHours, hourly: PLUME_GFS_HOURLY };
  // A 5x5 source micro-grid at 0.75 deg (+/-1.5 deg, ~150 km): resolves the
  // near-source winds without pushing a cold load over the 600/min burst cap.
  const m = microAxes(source.lat, source.lon, 1.5, 0.75);
  // Raw responses of this call's network fetches (unset when served from cache).
  const fresh: { national?: unknown[]; micro?: unknown[] } = {};
  // Grid size is part of the cache key: a cube parsed for 77 nodes must never
  // be served to a 198-node sampler.
  const national = cachedJsonFetch(
    `gfs:conus:plume10d:${lats.length}x${lons.length}:${windowKey}`,
    () =>
      fetchGfsChunked(lats, lons, plumeOpts, 20_000, PLUME_CHUNK_CONCURRENCY).then((raw) => {
        fresh.national = raw;
        return raw;
      }),
    (raw: unknown) => parseGfsResponse(raw, lats, lons),
    { freshTtlMs: PLUME_FRESH_MS, isFresh: plumeCycleFresh, force, signal },
  );
  const micro = cachedJsonFetch(
    `gfs:plume:micro10d:${m.lats[0]},${m.lons[0]},${m.lats.length}x${m.lons.length}:${windowKey}`,
    () =>
      fetchGfsChunked(m.lats, m.lons, plumeOpts, 20_000, PLUME_CHUNK_CONCURRENCY).then((raw) => {
        fresh.micro = raw;
        return raw;
      }),
    (raw: unknown) => parseGfsResponse(raw, m.lats, m.lons),
    { freshTtlMs: PLUME_FRESH_MS, isFresh: plumeCycleFresh, force, signal },
  ).catch(() => null);
  const [nationalRes, microRes] = await Promise.allSettled([national, micro]);
  if (nationalRes.status === 'fulfilled') {
    const grid = nationalRes.value.value;
    const microGrid = microRes.status === 'fulfilled' ? (microRes.value?.value ?? null) : null;
    if (releaseMs !== undefined && Number.isFinite(releaseMs)) {
      const times = grid.times;
      if (times.length && releaseMs < times[0]) {
        // The live window has moved past the release: replay the archived cube.
        const archived = await loadArchivedPlumeGrid(releaseMs);
        if (archived) return archived;
      } else if (fresh.national) {
        // Fire-and-forget: archiving must never delay or fail the live load.
        const microRaw = fresh.micro ? { lats: m.lats, lons: m.lons, raw: fresh.micro } : null;
        void archivePlumeCube(releaseMs, source, grid, { lats, lons, raw: fresh.national }, microRaw).catch(() => undefined);
      } else if (Array.isArray(nationalRes.value.raw)) {
        // Cache hit for a newly selected release date inside the 7-day window:
        // seed its archive from the cached cube if none exists yet so EXPORT CASE works.
        const cachedNational = nationalRes.value.raw as unknown[];
        const cachedMicro =
          microRes.status === 'fulfilled' && Array.isArray(microRes.value?.raw)
            ? { lats: m.lats, lons: m.lons, raw: microRes.value.raw as unknown[] }
            : null;
        void hasCacheEntry(plumeArchiveKey(releaseMs))
          .then((exists) =>
            exists ? undefined : archivePlumeCube(releaseMs, source, grid, { lats, lons, raw: cachedNational }, cachedMicro),
          )
          .catch(() => undefined);
      }
    }
    const note =
      nationalRes.value.fromCache === 'stale'
        ? 'cached forecast (rate-limit shield)'
        : undefined;
    return { grid, micro: microGrid, note };
  }
  if (signal?.aborted) throw nationalRes.reason;
  // A release older than the live window can still be replayed offline.
  if (releaseMs !== undefined && Number.isFinite(releaseMs)) {
    const archived = await loadArchivedPlumeGrid(releaseMs);
    if (archived) return archived;
  }
  // Dense-cube failover: the national 77-node cube is smaller and faster on
  // timeouts, but skip it on HTTP 429 so we never hammer an already-throttled
  // Open-Meteo endpoint with 77 more calls.
  const rateLimited = String((nationalRes.reason as Error)?.message ?? '').includes('HTTP 429');
  if (!rateLimited) {
    const coarse = await fetchCoarsePlumeGrid(signal, force).catch(() => null);
    if (coarse) return { grid: coarse, micro: null, note: 'coarse 77-node grid (dense cube unavailable)' };
  }
  // Cold-cache failover (e.g. Open-Meteo 429): MET Norway's compact forecast
  // runs ~9 days (hourly, then 6-hourly), enough for the 7-day plume drift.
  // A single source column is more faithful here than a coarse CONUS grid,
  // whose interpolated corners can cancel Iowa's local north-easterly flow.
  const backup = await fetchMetNorwayPointGrid(
    source.lat,
    source.lon,
    { south: CONUS_GRID.south, north: CONUS_GRID.north, west: CONUS_GRID.west, east: CONUS_GRID.east },
    signal,
    PLUME_MET_STEPS,
  );
  return { grid: backup, micro: null, note: 'MET source-column backup' };
}

/**
 * Store a release-day slice of a freshly fetched plume cube while it still
 * covers the release. A copy that would lose hours at the start of the
 * release day never overwrites an existing archive.
 */
async function archivePlumeCube(
  releaseMs: number,
  source: LatLon,
  grid: WindGrid,
  national: { lats: number[]; lons: number[]; raw: unknown[] },
  micro: { lats: number[]; lons: number[]; raw: unknown[] } | null,
): Promise<void> {
  const times = grid.times;
  if (!times.length || releaseMs < times[0] || releaseMs > times[times.length - 1]) return;
  const key = plumeArchiveKey(releaseMs);
  const win = plumeArchiveWindow(releaseMs, PLUME_MAX_H);
  if (times[0] > win.fromMs + 2 * HOUR_MS && (await hasCacheEntry(key))) return;
  // A newer cube replaces the wind, never the observations frozen so far.
  const prev = await loadPlumeArchive(key).catch(() => null);
  const savedAt = Date.now();
  await savePlumeArchive(key, {
    v: 2,
    savedAt,
    releaseMs,
    source: { lat: source.lat, lon: source.lon },
    national: { lats: national.lats, lons: national.lons, raw: trimGfsRaw(national.raw, win.fromMs, win.toMs) },
    micro: micro ? { lats: micro.lats, lons: micro.lons, raw: trimGfsRaw(micro.raw, win.fromMs, win.toMs) } : null,
    // Observations frozen for a different source on the same day never carry over.
    ...(prev?.savedObs && (!prev.savedObs.source || distanceM(prev.savedObs.source, source) < 50_000)
      ? { savedObs: prev.savedObs }
      : {}),
    expiresAt: savedAt + PLUME_ARCHIVE_TTL_MS,
  });
}

/** The archived release-day cube, when one exists and actually covers the release. */
async function loadArchivedPlumeGrid(releaseMs: number): Promise<PlumeGridBundle | null> {
  try {
    const a = await loadPlumeArchive(plumeArchiveKey(releaseMs));
    if (!a) return null;
    const grid = parseGfsResponse(a.national.raw, a.national.lats, a.national.lons);
    if (!grid.times.length || releaseMs < grid.times[0] || releaseMs > grid.times[grid.times.length - 1]) return null;
    let micro: WindGrid | null = null;
    try {
      micro = a.micro ? parseGfsResponse(a.micro.raw, a.micro.lats, a.micro.lons) : null;
    } catch {
      micro = null;
    }
    return { grid, micro, note: 'archived wind (release-day copy)', archived: true, savedObs: a.savedObs ?? null };
  } catch {
    return null;
  }
}

/** Coarse 77-node 10-day cube, used when the dense plume cube cannot be fetched. */
function fetchCoarsePlumeGrid(signal?: AbortSignal, force = false): Promise<WindGrid> {
  const { lats, lons } = conusAxes();
  const plumeOpts: GfsUrlOptions = { pastHours: 168, forecastHours: 240, hourly: PLUME_GFS_HOURLY };
  return cachedJsonFetch(
    `gfs:conus:plume10d:${lats.length}x${lons.length}:168p240f:wind5lpvs`,
    () => fetchGfsChunked(lats, lons, plumeOpts, 20_000),
    (raw: unknown) => parseGfsResponse(raw, lats, lons),
    { freshTtlMs: PLUME_FRESH_MS, isFresh: plumeCycleFresh, force, signal },
  ).then((res) => res.value);
}

/** 7x7 (49-point) micro-grid at 0.7° spacing centred on a locked eye. */
export async function fetchMicroGrid(lat: number, lon: number, signal?: AbortSignal, force = false): Promise<GridFetchMeta> {
  const { lats, lons } = microAxes(lat, lon);
  const key = `gfs:micro:${lats[0]},${lons[0]}`;
  try {
    const res = await cachedJsonFetch(
      key,
      () => fetchGfsChunked(lats, lons, {}, 20_000),
      (raw: unknown) => parseGfsResponse(raw, lats, lons),
      { freshTtlMs: GFS_FRESH_MS, force, signal },
    );
    return {
      grid: res.value,
      note: res.fromCache === 'stale' ? 'cached' : undefined,
    };
  } catch (err) {
    if (signal?.aborted) throw err;
    const backup = await fetchMetNorwayBackupGrid(
      { south: lats[0], north: lats[lats.length - 1], ny: 3, west: lons[0], east: lons[lons.length - 1], nx: 3 },
      signal,
    );
    return { grid: backup, note: 'MET backup' };
  }
}

export interface RadarFrame {
  time: number; // epoch ms
  url: string; // tile template
}

/** RainViewer tile hosts: https on rainviewer.com or a subdomain, nothing else. */
const RAINVIEWER_HOST_RE = /^https:\/\/([a-z0-9-]+\.)*rainviewer\.com$/i;
/** Frame paths look like `/v2/radar/1732550400` or `/v2/radar/abc123def`. */
const RAINVIEWER_PATH_RE = /^\/[A-Za-z0-9/_-]{1,120}$/;

/**
 * Radar frames from a RainViewer `weather-maps.json` body. The host and every
 * path are validated before they become tile URLs, so a tampered or broken
 * index can never point the map at another origin (the CSP blocks that too;
 * this keeps the URLs sane before they get that far).
 */
export function parseRainViewerFrames(raw: unknown): RadarFrame[] {
  const j = raw as { host?: unknown; radar?: { past?: unknown } } | null;
  if (!j || typeof j !== 'object' || typeof j.host !== 'string' || !RAINVIEWER_HOST_RE.test(j.host)) return [];
  const past = Array.isArray(j.radar?.past) ? (j.radar.past as unknown[]) : [];
  const out: RadarFrame[] = [];
  for (const f of past) {
    const fr = f as { time?: unknown; path?: unknown } | null;
    if (!fr || typeof fr.time !== 'number' || !Number.isFinite(fr.time) || fr.time <= 0) continue;
    if (typeof fr.path !== 'string' || !RAINVIEWER_PATH_RE.test(fr.path) || fr.path.includes('//')) continue;
    out.push({ time: fr.time * 1000, url: `${j.host}${fr.path}/256/{z}/{x}/{y}/2/1_1.png` });
  }
  return out;
}

export async function fetchRainViewer(signal?: AbortSignal): Promise<RadarFrame[]> {
  return parseRainViewerFrames(await getJson<unknown>(RAINVIEWER_INDEX, { signal }));
}

export interface AlertCollection {
  type: 'FeatureCollection';
  features: NwsFeature[];
}

const zoneGeomCache = new Map<string, NwsGeometry | null>();
const MAX_ZONES_PER_ALERT = 6;
const MAX_ZONE_FETCHES = 20;
const NWS_ZONE_URL_RE = /^https:\/\/api\.weather\.gov\/zones\/[a-z]{2,16}\/[A-Z0-9]{4,8}$/i;

/** True only for canonical NWS zone URLs (`https://api.weather.gov/zones/<type>/<id>`). */
export function isNwsZoneUrl(url: unknown): url is string {
  return typeof url === 'string' && NWS_ZONE_URL_RE.test(url);
}

async function fetchZoneGeometry(url: string, signal?: AbortSignal): Promise<NwsGeometry | null> {
  if (!isNwsZoneUrl(url)) return null;
  if (zoneGeomCache.has(url)) return zoneGeomCache.get(url) ?? null;
  try {
    const z = await getJson<{ geometry?: NwsGeometry | null }>(
      url,
      { signal, headers: { Accept: 'application/geo+json' } },
      10_000,
    );
    const geom = z.geometry ?? null;
    zoneGeomCache.set(url, geom);
    return geom;
  } catch {
    return null;
  }
}

export async function fetchAlerts(signal?: AbortSignal): Promise<AlertCollection> {
  const j = await getJson<AlertCollection>(NWS_ALERTS, { signal, headers: { Accept: 'application/geo+json' } }, 30_000);
  const features = j.features ?? [];
  // Most NWS Air Quality / Pollution / Hazmat alerts attach county/forecast
  // zone IDs with `geometry: null`. Hydrate their polygons so they appear on
  // the map and in the tracker list the moment NWS publishes them.
  let remaining = MAX_ZONE_FETCHES;
  const targets = features.filter(
    (f) => !f.geometry && classifyAlert(f.properties?.event).category === 'air' && (f.properties?.affectedZones?.length ?? 0) > 0,
  );
  if (targets.length > 0) {
    await Promise.all(
      targets.map(async (f) => {
        const zones = (f.properties?.affectedZones ?? []).slice(0, MAX_ZONES_PER_ALERT);
        const geoms: (NwsGeometry | null)[] = [];
        for (const zUrl of zones) {
          if (signal?.aborted) return;
          if (!isNwsZoneUrl(zUrl)) continue;
          if (!zoneGeomCache.has(zUrl)) {
            if (remaining <= 0) break;
            remaining--;
          }
          geoms.push(await fetchZoneGeometry(zUrl, signal));
        }
        const merged = mergeZoneGeometries(geoms);
        if (merged) f.geometry = merged;
      }),
    );
  }
  return { type: 'FeatureCollection', features };
}

export interface SpcCollection {
  type: 'FeatureCollection';
  features: { type: 'Feature'; geometry: unknown; properties: Record<string, unknown> }[];
}

export async function fetchSpc(signal?: AbortSignal): Promise<SpcCollection> {
  const j = await getJson<SpcCollection>(SPC_DAY1, { signal });
  return { type: 'FeatureCollection', features: j.features ?? [] };
}

export interface GeoResult {
  id: number;
  name: string;
  latitude: number;
  longitude: number;
  admin1?: string;
  country_code?: string;
  country?: string;
}

export async function geocode(name: string, signal?: AbortSignal): Promise<GeoResult[]> {
  const url = `${GEOCODE}?name=${encodeURIComponent(name.trim().slice(0, 120))}&count=6&language=en&format=json`;
  const j = await getJson<{ results?: GeoResult[] }>(url, { signal }, 12_000);
  return j.results ?? [];
}

/**
 * Latest PM2.5 from EPA AirNow monitors and Clarity community sensors, merged.
 * Each network fails soft; this throws only when both are unavailable.
 */
export async function fetchAirQuality(signal?: AbortSignal, force = false): Promise<AqStation[]> {
  const networks = Object.keys(AQ_FEEDS) as AqNetwork[];
  const results = await Promise.allSettled(
    networks.map((net) =>
      cachedJsonFetch(
        `airfire:pm25:${net}`,
        async () => slimAirFireGeoJson(await getJson<unknown>(AQ_FEEDS[net], { signal }, 30_000)),
        (raw) => parseAirFireGeoJson(raw, net, Date.now()),
        { freshTtlMs: AQ_FRESH_MS, force, signal },
      ),
    ),
  );
  if (signal?.aborted) throw new Error('aborted');
  const out: AqStation[] = [];
  const errors: string[] = [];
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') out.push(...r.value.value);
    else errors.push(`${networks[i]}: ${(r.reason as Error)?.message ?? 'failed'}`);
  });
  if (errors.length === networks.length) throw new Error(errors.join('; '));
  return out;
}

// ---------------------------------------------------------------------------
// Multi-model plume check (ECMWF IFS + CMC GEM) and live airport winds (IEM)

export interface EnsembleGrids {
  ecmwf: WindGrid | null;
  gem: WindGrid | null;
  ecmwfMicro?: WindGrid | null;
  gemMicro?: WindGrid | null;
}

const ENSEMBLE_MODELS_FETCHED: readonly ExtraEnsembleModelId[] = ['ecmwf', 'gem'];

async function fetchEnsembleChunked(
  model: ExtraEnsembleModelId,
  lats: number[],
  lons: number[],
  signal?: AbortSignal,
): Promise<unknown[]> {
  const chunks = chunkGridPoints(lats, lons, GFS_CHUNK_POINTS);
  const parts: unknown[][] = [];
  for (const pts of chunks) {
    const raw = await withOpenMeteoSlot(() => getJson<unknown>(buildEnsembleUrl(model, pts), { signal }, 25_000));
    parts.push(Array.isArray(raw) ? raw : [raw]);
  }
  return parts.flat();
}

/**
 * On-demand 11 x 7 = 77-node ECMWF IFS and CMC GEM wind cubes (20-54N /
 * 126-54W) plus a 3 x 3 = 9-node source micro-grid so local fronts near the
 * release are never smeared across coarse cells. Cached for one GFS cycle and
 * gated by the shared Open-Meteo slot pool. Each model fails soft to null.
 */
export async function fetchEnsembleGrids(
  signal?: AbortSignal,
  force = false,
  source: LatLon = IAAAP_SOURCE,
): Promise<EnsembleGrids> {
  const { lats, lons } = ensembleAxes();
  const m = ensembleMicroAxes(source);
  const results = await Promise.allSettled(
    ENSEMBLE_MODELS_FETCHED.map(async (model) => {
      const grid = await cachedJsonFetch(
        `ensemble:${model}:${lats.length}x${lons.length}:168p168f:na20-54`,
        () => fetchEnsembleChunked(model, lats, lons, signal),
        (raw: unknown) => parseEnsembleResponse(model, raw, lats, lons),
        { freshTtlMs: PLUME_FRESH_MS, isFresh: plumeCycleFresh, force, signal },
      );
      const micro = await cachedJsonFetch(
        `ensemble:${model}:micro:${m.lats[0]},${m.lons[0]}:168p168f`,
        () => fetchEnsembleChunked(model, m.lats, m.lons, signal),
        (raw: unknown) => parseEnsembleResponse(model, raw, m.lats, m.lons),
        { freshTtlMs: PLUME_FRESH_MS, isFresh: plumeCycleFresh, force, signal },
      ).catch(() => null);
      return { grid: grid.value, micro: micro?.value ?? null };
    }),
  );
  if (signal?.aborted) throw new Error('aborted');
  const pick = (i: number) => (results[i].status === 'fulfilled' ? results[i].value : null);
  const ecmwf = pick(0);
  const gem = pick(1);
  return {
    ecmwf: ecmwf?.grid ?? null,
    gem: gem?.grid ?? null,
    ecmwfMicro: ecmwf?.micro ?? null,
    gemMicro: gem?.micro ?? null,
  };
}

/** IEM ASOS currents refresh every few minutes; a 5 min cache keeps reloads polite. */
export const ASOS_FRESH_MS = 5 * 60_000;

/**
 * Latest METAR surface winds from the IEM `<ST>_ASOS` networks, fetched in
 * parallel. Each network fails soft; stations reported by more than one
 * network keep their freshest observation. Throws only when every network
 * failed.
 */
export async function fetchAsosWinds(networks: readonly string[], signal?: AbortSignal): Promise<AsosWindObs[]> {
  const nets = [...new Set(networks.filter((n) => /^[A-Z]{2}_ASOS$/.test(n)))];
  if (nets.length === 0) return [];
  const results = await Promise.allSettled(
    nets.map((net) =>
      cachedJsonFetch(
        `iem:asos:${net}`,
        () => getJson<unknown>(iemAsosUrl(net), { signal }, 20_000),
        (raw: unknown) => parseIemAsosCurrents(raw, Date.now()),
        { freshTtlMs: ASOS_FRESH_MS, signal },
      ),
    ),
  );
  if (signal?.aborted) throw new Error('aborted');
  const byStation = new Map<string, AsosWindObs>();
  const errors: string[] = [];
  results.forEach((r, i) => {
    if (r.status !== 'fulfilled') {
      errors.push(`${nets[i]}: ${(r.reason as Error)?.message ?? 'failed'}`);
      return;
    }
    for (const o of r.value.value) {
      const prev = byStation.get(o.station);
      if (!prev || o.validMs > prev.validMs) byStation.set(o.station, o);
    }
  });
  if (errors.length === nets.length) throw new Error(errors.join('; '));
  return [...byStation.values()];
}
