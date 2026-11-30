// Rate-limit shield for Open-Meteo GFS queries:
// 1. Deduplicates concurrent identical requests (stops React 19 StrictMode / HMR double-billing).
// 2. Persists responses in browser CacheStorage (15-30 min fresh TTL -> 0 calls on page reloads).
// 3. Serves up to 12h-old cached forecast cubes seamlessly if Open-Meteo returns HTTP 429.
// 4. Falls back to MET Norway (api.met.no, CORS *, keyless) on a cold cache when Open-Meteo is 429'd.

import { buildAxes, LEVELS, type LevelKey, type WindGrid } from './grid';
import { gridPoints } from './openMeteo';
import { MS_TO_MPH, windToUV } from './wind';
import type { ObsAnchor } from './correction';
import type { LatLon } from './geo';

const CACHE_NAME = 'stormeye-wind-v1';
const STALE_MAX_MS = 12 * 3_600_000; // 12h (a 24h GFS cube still covers the next 12h!)
export const MET_NORWAY_ENDPOINT = 'https://api.met.no/weatherapi/locationforecast/2.0/compact';

interface CacheEnvelope {
  savedAt: number;
  data: unknown;
}

const memCache = new Map<string, CacheEnvelope>();
const inflight = new Map<string, Promise<unknown>>();

const ARCHIVE_PREFIX = 'gfs:plume:archive:';
/**
 * Release-day plume archives live in their own CacheStorage bucket so the
 * rolling wind cache can never evict or overwrite them. Archives saved before
 * this bucket existed are still read from (and copied out of) the wind bucket.
 */
export const PLUME_ARCHIVE_CACHE_NAME = 'stormeye-plume-archives-v1';
const isArchiveKey = (key: string) => key.startsWith(ARCHIVE_PREFIX);
const cacheUrl = (key: string) => `https://stormeye.local/${encodeURIComponent(key)}`;

async function readBucket(bucket: string, key: string): Promise<CacheEnvelope | null> {
  if (typeof caches === 'undefined') return null;
  try {
    const cache = await caches.open(bucket);
    const res = await cache.match(new Request(cacheUrl(key)));
    if (!res) return null;
    const env = (await res.json()) as CacheEnvelope;
    return env && typeof env.savedAt === 'number' ? env : null;
  } catch {
    /* ignore unavailable CacheStorage (e.g. opaque origins / tests) */
    return null;
  }
}

async function writeBucket(bucket: string, key: string, env: CacheEnvelope): Promise<void> {
  if (typeof caches === 'undefined') return;
  try {
    const cache = await caches.open(bucket);
    await cache.put(
      new Request(cacheUrl(key)),
      new Response(JSON.stringify(env), { headers: { 'Content-Type': 'application/json' } }),
    );
  } catch {
    /* quota or private-mode restriction — memCache still holds it */
  }
}

async function readCache(key: string): Promise<CacheEnvelope | null> {
  const mem = memCache.get(key);
  if (mem) return mem;
  let env: CacheEnvelope | null;
  if (isArchiveKey(key)) {
    env = await readBucket(PLUME_ARCHIVE_CACHE_NAME, key);
    if (!env) {
      // Legacy location (saved before the dedicated bucket): migrate a copy.
      env = await readBucket(CACHE_NAME, key);
      if (env) void writeBucket(PLUME_ARCHIVE_CACHE_NAME, key, env);
    }
  } else {
    env = await readBucket(CACHE_NAME, key);
  }
  if (env) memCache.set(key, env);
  return env;
}

async function writeCache(key: string, data: unknown): Promise<void> {
  const env: CacheEnvelope = { savedAt: Date.now(), data };
  memCache.set(key, env);
  await writeBucket(isArchiveKey(key) ? PLUME_ARCHIVE_CACHE_NAME : CACHE_NAME, key, env);
}

/** Every cache key in a bucket (CacheStorage only; empty when unavailable). */
async function bucketKeys(bucket: string): Promise<string[]> {
  if (typeof caches === 'undefined') return [];
  try {
    const cache = await caches.open(bucket);
    const reqs = await cache.keys();
    return reqs.map((r) => decodeURIComponent(new URL(r.url).pathname.slice(1)));
  } catch {
    return [];
  }
}

// ---------- Release-day plume wind archive ----------
//
// The live plume cube only reaches 168 h into the past, so an event older than
// a week would lose its wind history. While a fetched cube still covers the
// release, a trimmed copy of it is stored under a release-date key and served
// back once the live window has moved on. Observations seen during the live
// week (radar / alert anchors, airport wind bias) are frozen into the same
// record so a replay keeps its calibration. Records are kept 90 days locally
// and can be exported to / imported from a JSON case file indefinitely.

const DAY_MS = 86_400_000;
/** How long a release-day archive is kept and served locally. */
export const PLUME_ARCHIVE_TTL_MS = 90 * DAY_MS;
/** Frozen anchors kept per archive (oldest dropped first). */
export const MAX_FROZEN_ANCHORS = 64;

/** CacheStorage key of the plume wind archive for the UTC date of `releaseMs`. */
export function plumeArchiveKey(releaseMs: number): string {
  const safeMs = Number.isFinite(releaseMs) ? Math.max(-8.64e15, Math.min(8.64e15, releaseMs)) : 0;
  return `${ARCHIVE_PREFIX}${new Date(safeMs).toISOString().slice(0, 10)}`;
}

/** UTC release date (`YYYY-MM-DD`) of an archive key, or null for any other key. */
export function plumeArchiveDate(key: string): string | null {
  if (!isArchiveKey(key)) return null;
  const d = key.slice(ARCHIVE_PREFIX.length);
  return /^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(Date.parse(`${d}T00:00:00Z`)) ? d : null;
}

/** Hour window an archive for `releaseMs` keeps: the whole UTC release day plus `holdH` of drift. */
export function plumeArchiveWindow(releaseMs: number, holdH: number): { fromMs: number; toMs: number } {
  const day = Math.floor(releaseMs / DAY_MS) * DAY_MS;
  return { fromMs: day - 2 * 3_600_000, toMs: day + DAY_MS + holdH * 3_600_000 };
}

/** Airport-wind bias frozen from the live week (same shape as `AsosBiasInput`). */
export interface FrozenAsosBias {
  biasU: number;
  biasV: number;
  stationCount: number;
  nowMs: number;
}

/** Observations frozen into an archive while the release was inside the live window. */
export interface PlumeSavedObs {
  anchors: ObsAnchor[];
  asosBias?: FrozenAsosBias | null;
  savedAt: number;
  label?: string;
  source?: LatLon;
}

/** Raw plume cube slice plus the axes it was requested on (so a later grid change cannot misparse it). */
export interface PlumeArchiveRecord {
  /** 1 = wind only (legacy), 2 = may also carry frozen observations and metadata. */
  v: 1 | 2;
  savedAt: number;
  national: { lats: number[]; lons: number[]; raw: unknown[] };
  micro: { lats: number[]; lons: number[]; raw: unknown[] } | null;
  /** Release epoch ms the archive was saved for (v2). */
  releaseMs?: number;
  /** Plume source the archive was saved for (v2). */
  source?: LatLon & { label?: string };
  savedObs?: PlumeSavedObs;
  /** Local expiry, epoch ms. Default `savedAt + 90 days`. */
  expiresAt?: number;
}
/** Back-compat alias. */
export type PlumeArchive = PlumeArchiveRecord;

/** Lightweight description of a stored archive (no wind data). */
export interface PlumeArchiveMeta {
  key: string;
  /** UTC release date, `YYYY-MM-DD`. */
  date: string;
  savedAt: number;
  expiresAt: number;
  expired: boolean;
  releaseMs: number | null;
  source: (LatLon & { label?: string }) | null;
  anchorCount: number;
  hasAsosBias: boolean;
  /** Observations were frozen into the archive. */
  hasObs: boolean;
}

export function plumeArchiveExpiresAt(a: Pick<PlumeArchiveRecord, 'savedAt' | 'expiresAt'>): number {
  return typeof a.expiresAt === 'number' && Number.isFinite(a.expiresAt) ? a.expiresAt : a.savedAt + PLUME_ARCHIVE_TTL_MS;
}

function isRecord(a: unknown): a is PlumeArchiveRecord {
  const r = a as PlumeArchiveRecord | undefined;
  return !!r && (r.v === 1 || r.v === 2) && Array.isArray(r.national?.raw);
}

/** Store an archive; a missing `expiresAt` defaults to `savedAt + 90 days`. */
export async function savePlumeArchive(key: string, archive: PlumeArchiveRecord): Promise<void> {
  await writeCache(key, { ...archive, expiresAt: plumeArchiveExpiresAt(archive) } satisfies PlumeArchiveRecord);
}

/** The archive under `key`, or null when missing, malformed or past its 90-day expiry. */
export async function loadPlumeArchive(key: string, nowMs = Date.now()): Promise<PlumeArchiveRecord | null> {
  const env = await readCache(key);
  const a = env?.data;
  if (!isRecord(a)) return null;
  if (plumeArchiveExpiresAt(a) < nowMs) return null;
  return a;
}

/**
 * Merge newly observed anchors into the frozen set: the live correction plan
 * only sees the last ~2 h of radar frames, so earlier evidence would otherwise
 * be lost. Anchors are keyed by kind + hour + label; a newer reading of the
 * same key replaces the older one. Sorted by time, newest `max` kept.
 */
export function mergeFrozenAnchors(
  prev: readonly ObsAnchor[],
  next: readonly ObsAnchor[],
  max = MAX_FROZEN_ANCHORS,
): ObsAnchor[] {
  const keyOf = (a: ObsAnchor) => `${a.kind}|${Math.round(a.timeMs / 3_600_000)}|${a.label}`;
  const byKey = new Map<string, ObsAnchor>();
  for (const a of prev) byKey.set(keyOf(a), a);
  for (const a of next) byKey.set(keyOf(a), a);
  const all = [...byKey.values()].sort((a, b) => a.timeMs - b.timeMs);
  return all.slice(Math.max(0, all.length - Math.max(0, max)));
}

/**
 * Freeze observations into an existing archive (anchors are merged, the
 * newest airport bias wins). Returns false when there is no live archive.
 */
export async function updatePlumeArchiveObs(key: string, savedObs: PlumeSavedObs): Promise<boolean> {
  const a = await loadPlumeArchive(key);
  if (!a) return false;
  const prev = a.savedObs;
  const merged: PlumeSavedObs = {
    ...savedObs,
    anchors: mergeFrozenAnchors(prev?.anchors ?? [], savedObs.anchors),
    asosBias: savedObs.asosBias ?? prev?.asosBias ?? null,
  };
  await writeCache(key, { ...a, v: 2, savedObs: merged, expiresAt: plumeArchiveExpiresAt(a) } satisfies PlumeArchiveRecord);
  return true;
}

function metaOf(key: string, a: PlumeArchiveRecord, nowMs: number): PlumeArchiveMeta | null {
  const date = plumeArchiveDate(key);
  if (!date) return null;
  const expiresAt = plumeArchiveExpiresAt(a);
  const anchors = a.savedObs?.anchors ?? [];
  return {
    key,
    date,
    savedAt: a.savedAt,
    expiresAt,
    expired: expiresAt < nowMs,
    releaseMs: typeof a.releaseMs === 'number' && Number.isFinite(a.releaseMs) ? a.releaseMs : null,
    source: a.source ?? null,
    anchorCount: anchors.length,
    hasAsosBias: !!a.savedObs?.asosBias,
    hasObs: anchors.length > 0 || !!a.savedObs?.asosBias,
  };
}

/** Every stored release-day archive (dedicated bucket, legacy bucket and memory), newest date first. */
export async function listPlumeArchives(nowMs = Date.now()): Promise<PlumeArchiveMeta[]> {
  const keys = new Set<string>();
  for (const k of memCache.keys()) if (isArchiveKey(k)) keys.add(k);
  for (const k of await bucketKeys(PLUME_ARCHIVE_CACHE_NAME)) if (isArchiveKey(k)) keys.add(k);
  for (const k of await bucketKeys(CACHE_NAME)) if (isArchiveKey(k)) keys.add(k);
  const out: PlumeArchiveMeta[] = [];
  for (const key of keys) {
    const env = await readCache(key);
    const data = env?.data;
    if (!isRecord(data)) continue;
    const m = metaOf(key, data, nowMs);
    if (m) out.push(m);
  }
  return out.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

// ---------- Offline case file (export / import) ----------

export const PLUME_CASE_KIND = 'stormeye-plume-case';
export const PLUME_CASE_VERSION = 1;
/** Hard ceiling on an imported case file, bytes of JSON text. */
export const PLUME_CASE_MAX_BYTES = 64 * 1024 * 1024;

export interface PlumeCaseFile {
  kind: typeof PLUME_CASE_KIND;
  v: typeof PLUME_CASE_VERSION;
  exportedAt: number;
  key: string;
  releaseMs: number;
  source: LatLon & { label?: string };
  archive: PlumeArchiveRecord;
}

export interface ParsedPlumeCase {
  key: string;
  releaseMs: number;
  source: LatLon & { label?: string };
  archive: PlumeArchiveRecord;
}

/** `stormeye-case-<YYYY-MM-DD>.json` for the UTC release date. */
export function plumeCaseFileName(releaseMs: number): string {
  return `stormeye-case-${new Date(releaseMs).toISOString().slice(0, 10)}.json`;
}

export function buildPlumeCaseFile(
  archive: PlumeArchiveRecord,
  releaseMs: number,
  source: LatLon & { label?: string },
  nowMs = Date.now(),
): PlumeCaseFile {
  const src = { lat: source.lat, lon: source.lon, ...(source.label ? { label: source.label.slice(0, 80) } : {}) };
  return {
    kind: PLUME_CASE_KIND,
    v: PLUME_CASE_VERSION,
    exportedAt: nowMs,
    key: plumeArchiveKey(releaseMs),
    releaseMs,
    source: src,
    archive: { ...archive, v: 2, releaseMs, source: archive.source ?? src },
  };
}

const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const isLat = (x: unknown) => finite(x) && Math.abs(x) <= 90;
const isLon = (x: unknown) => finite(x) && Math.abs(x) <= 180;
const isAxis = (x: unknown, isCoord: (v: unknown) => boolean) =>
  Array.isArray(x) &&
  x.length > 0 &&
  x.length <= 1000 &&
  x.every((v, i) => isCoord(v) && (i === 0 || (v as number) > (x[i - 1] as number)));

const MAX_CASE_POINTS = 2500;
const MAX_CASE_HOURS = 1000;
const MAX_CASE_VARS = 40;
const HOURLY_KEY_RE = /^[a-z0-9_]{1,48}$/i;
const CASE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?$/;

function isValidCaseTime(t: unknown): t is string {
  if (typeof t !== 'string' || t.length > 32 || !CASE_TIME_RE.test(t)) return false;
  return Number.isFinite(Date.parse(/Z|[+-]\d{2}:?\d{2}$/.test(t) ? t : `${t}Z`));
}

function parseCube(x: unknown): PlumeArchiveRecord['national'] | null {
  const c = x as { lats?: unknown; lons?: unknown; raw?: unknown } | null;
  if (!c || typeof c !== 'object') return null;
  if (!isAxis(c.lats, isLat) || !isAxis(c.lons, isLon) || !Array.isArray(c.raw)) return null;
  const lats = c.lats as number[];
  const lons = c.lons as number[];
  const raw = c.raw as unknown[];
  if (raw.length !== lats.length * lons.length || raw.length > MAX_CASE_POINTS) return null;
  const cleanRaw: Record<string, unknown>[] = [];
  let expectedNt = 0;
  for (const loc of raw) {
    if (!loc || typeof loc !== 'object' || Array.isArray(loc)) return null;
    const rec = loc as Record<string, unknown>;
    const h = rec.hourly as Record<string, unknown> | undefined;
    if (!h || typeof h !== 'object' || Array.isArray(h) || !Array.isArray(h.time)) return null;
    if (h.time.length === 0 || h.time.length > MAX_CASE_HOURS) return null;
    if (expectedNt === 0) expectedNt = h.time.length;
    else if (h.time.length !== expectedNt) return null;
    const cleanTime: string[] = [];
    for (const t of h.time) {
      if (!isValidCaseTime(t)) return null;
      cleanTime.push(t);
    }
    const entries = Object.entries(h);
    if (entries.length > MAX_CASE_VARS) return null;
    const cleanHourly: Record<string, unknown> = { time: cleanTime };
    for (const [k, v] of entries) {
      if (k === 'time') continue;
      if (k === '__proto__' || k === 'constructor' || k === 'prototype' || !HOURLY_KEY_RE.test(k)) continue;
      if (!Array.isArray(v) || v.length !== cleanTime.length) return null;
      const nums: (number | null)[] = [];
      for (const item of v) {
        if (item === null) nums.push(null);
        else if (finite(item)) nums.push(item);
        else return null;
      }
      cleanHourly[k] = nums;
    }
    const cleanLoc: Record<string, unknown> = { hourly: cleanHourly };
    if (finite(rec.utc_offset_seconds)) cleanLoc.utc_offset_seconds = rec.utc_offset_seconds;
    if (finite(rec.elevation)) cleanLoc.elevation = rec.elevation;
    cleanRaw.push(cleanLoc);
  }
  return { lats: [...lats], lons: [...lons], raw: cleanRaw };
}

function parseLatLonLabel(x: unknown): (LatLon & { label?: string }) | null {
  const s = x as { lat?: unknown; lon?: unknown; label?: unknown } | null;
  if (!s || typeof s !== 'object' || !isLat(s.lat) || !isLon(s.lon)) return null;
  return {
    lat: s.lat as number,
    lon: s.lon as number,
    ...(typeof s.label === 'string' ? { label: s.label.slice(0, 80) } : {}),
  };
}

function parseAnchor(x: unknown): ObsAnchor | null {
  const a = x as Record<string, unknown> | null;
  if (!a || typeof a !== 'object') return null;
  const obs = parseLatLonLabel(a.obs);
  const model = parseLatLonLabel(a.model);
  if (!obs || !model) return null;
  if (a.kind !== 'radar' && a.kind !== 'alert') return null;
  if (!finite(a.timeMs) || !finite(a.weight) || !finite(a.maxKm) || !finite(a.obsKm) || !finite(a.bearing)) return null;
  return {
    kind: a.kind,
    label: typeof a.label === 'string' ? a.label.slice(0, 120) : a.kind,
    timeMs: a.timeMs,
    ...(typeof a.group === 'string' ? { group: a.group.slice(0, 40) } : {}),
    obs: { lat: obs.lat, lon: obs.lon },
    model: { lat: model.lat, lon: model.lon },
    weight: Math.max(0, Math.min(1, a.weight)),
    maxKm: Math.max(0, Math.min(500, a.maxKm)),
    obsKm: Math.max(0, a.obsKm),
    bearing: a.bearing,
  };
}

function parseSavedObs(x: unknown): PlumeSavedObs | undefined {
  const o = x as Record<string, unknown> | null;
  if (!o || typeof o !== 'object' || !Array.isArray(o.anchors)) return undefined;
  const anchors = o.anchors
    .slice(0, MAX_FROZEN_ANCHORS)
    .map(parseAnchor)
    .filter((a): a is ObsAnchor => !!a);
  const b = o.asosBias as Record<string, unknown> | null | undefined;
  const asosBias: FrozenAsosBias | null =
    b && typeof b === 'object' && finite(b.biasU) && finite(b.biasV) && finite(b.stationCount) && finite(b.nowMs)
      ? {
          biasU: Math.max(-30, Math.min(30, b.biasU)),
          biasV: Math.max(-30, Math.min(30, b.biasV)),
          stationCount: Math.max(0, Math.round(b.stationCount)),
          nowMs: b.nowMs,
        }
      : null;
  const source = parseLatLonLabel(o.source);
  return {
    anchors,
    asosBias,
    savedAt: finite(o.savedAt) ? o.savedAt : Date.now(),
    ...(typeof o.label === 'string' ? { label: o.label.slice(0, 80) } : {}),
    ...(source ? { source: { lat: source.lat, lon: source.lon } } : {}),
  };
}

/**
 * Validate an untrusted, already JSON-parsed case file. Only plain data is
 * copied out: axes are bounded numeric arrays, every point has an hourly table
 * of arrays matching the axes, and observations are rebuilt field by field.
 * Returns null for anything that is not a StormEye case file.
 */
export function parsePlumeCaseFile(json: unknown): ParsedPlumeCase | null {
  const f = json as Record<string, unknown> | null;
  if (!f || typeof f !== 'object' || f.kind !== PLUME_CASE_KIND || f.v !== PLUME_CASE_VERSION) return null;
  if (!finite(f.releaseMs) || f.releaseMs <= 0) return null;
  const releaseMs = f.releaseMs;
  const key = plumeArchiveKey(releaseMs);
  if (f.key !== undefined && f.key !== key) return null;
  const source = parseLatLonLabel(f.source);
  if (!source) return null;
  const a = f.archive as Record<string, unknown> | null;
  if (!a || typeof a !== 'object' || (a.v !== 1 && a.v !== 2)) return null;
  const national = parseCube(a.national);
  if (!national) return null;
  const micro = a.micro === null || a.micro === undefined ? null : parseCube(a.micro);
  if (a.micro && !micro) return null;
  const savedObs = parseSavedObs(a.savedObs);
  const archive: PlumeArchiveRecord = {
    v: 2,
    savedAt: finite(a.savedAt) ? a.savedAt : Date.now(),
    national,
    micro,
    releaseMs,
    source,
    ...(savedObs ? { savedObs } : {}),
  };
  return { key, releaseMs, source, archive };
}

/**
 * Store a validated case file in the 90-day archive bucket. The local expiry
 * restarts from the import time, so an old case gets a fresh 90 days.
 */
export async function importPlumeCaseFile(json: unknown, nowMs = Date.now()): Promise<ParsedPlumeCase | null> {
  const c = parsePlumeCaseFile(json);
  if (!c) return null;
  const archive: PlumeArchiveRecord = { ...c.archive, expiresAt: nowMs + PLUME_ARCHIVE_TTL_MS };
  await writeCache(c.key, archive);
  return { ...c, archive };
}

/** Cheap existence check that avoids parsing a multi-megabyte archive body. */
export async function hasCacheEntry(key: string): Promise<boolean> {
  if (memCache.has(key)) return true;
  if (typeof caches === 'undefined') return false;
  const buckets = isArchiveKey(key) ? [PLUME_ARCHIVE_CACHE_NAME, CACHE_NAME] : [CACHE_NAME];
  for (const bucket of buckets) {
    try {
      const cache = await caches.open(bucket);
      if (await cache.match(new Request(cacheUrl(key)))) return true;
    } catch {
      /* ignore */
    }
  }
  return false;
}

export function clearWindMemCacheForTests() {
  memCache.clear();
  inflight.clear();
}

export interface CachedFetchResult<T> {
  value: T;
  raw: unknown;
  fromCache: 'fresh' | 'stale' | false;
}

/**
 * Fetch JSON with:
 * - fresh cache hit (`age < freshTtlMs`, or `isFresh` when supplied — that lets a
 *   caller key freshness on an upstream model cycle instead of wall-clock age),
 * - shared in-flight promise across concurrent callers (ignores individual caller abort so StrictMode
 *   remounts reuse the single network request instead of firing two),
 * - stale-on-error fallback (`age < STALE_MAX_MS`).
 */
export async function cachedJsonFetch<T>(
  cacheKey: string,
  fetcher: () => Promise<unknown>,
  parser: (raw: unknown) => T,
  opts: {
    freshTtlMs?: number;
    isFresh?: (savedAt: number, now: number) => boolean;
    force?: boolean;
    signal?: AbortSignal;
  },
): Promise<CachedFetchResult<T>> {
  const now = Date.now();
  const cached = await readCache(cacheKey);
  const freshTtlMs = opts.freshTtlMs ?? 0;
  if (
    cached &&
    !opts.force &&
    (opts.isFresh ? opts.isFresh(cached.savedAt, now) : now - cached.savedAt < freshTtlMs)
  ) {
    return { value: parser(cached.data), raw: cached.data, fromCache: 'fresh' };
  }

  let pending = inflight.get(cacheKey);
  if (!pending) {
    pending = fetcher()
      .then(async (raw) => {
        await writeCache(cacheKey, raw);
        return raw;
      })
      .finally(() => {
        inflight.delete(cacheKey);
      });
    inflight.set(cacheKey, pending);
  }

  try {
    const raw = await raceAbort(pending, opts.signal);
    return { value: parser(raw), raw, fromCache: false };
  } catch (err) {
    if (opts.signal?.aborted) throw err;
    if (cached && now - cached.savedAt < STALE_MAX_MS) {
      return { value: parser(cached.data), raw: cached.data, fromCache: 'stale' };
    }
    throw err;
  }
}

function raceAbort<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(new Error('aborted'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

// ---------- MET Norway cold-cache backup feed (keyless, CORS *) ----------

interface MetStep {
  time: string;
  data?: {
    instant?: {
      details?: {
        air_pressure_at_sea_level?: number;
        wind_from_direction?: number;
        wind_speed?: number;
        wind_speed_of_gust?: number;
      };
    };
    next_1_hours?: { details?: { precipitation_amount?: number } };
    next_6_hours?: { details?: { precipitation_amount?: number } };
  };
}

interface MetResponse {
  properties?: { timeseries?: MetStep[] };
}

// Approximate vertical wind speed multiplier + Ekman veering (deg clockwise in NH)
// used ONLY when Open-Meteo multi-level GFS is unavailable on a cold cache.
const PROFILE: Record<LevelKey, { mult: number; veerDeg: number }> = {
  '10m': { mult: 1.0, veerDeg: 0 },
  '80m': { mult: 1.32, veerDeg: 8 },
  '850': { mult: 1.75, veerDeg: 18 },
  '500': { mult: 2.55, veerDeg: 28 },
  '250': { mult: 3.6, veerDeg: 34 },
};

export function parseMetNorwayGrid(responses: MetResponse[], lats: number[], lons: number[], maxHours = 27): WindGrid {
  const nx = lons.length;
  const ny = lats.length;
  const n = nx * ny;
  if (responses.length !== n) throw new Error(`MET backup returned ${responses.length} points, expected ${n}`);

  const baseSeries = responses[0]?.properties?.timeseries ?? [];
  const times = baseSeries
    .slice(0, maxHours)
    .map((s) => Date.parse(s.time))
    .filter(Number.isFinite);
  const nt = times.length;
  if (nt === 0) throw new Error('MET backup returned no hourly steps');

  const series = () => Array.from({ length: nt }, () => new Float32Array(n).fill(NaN));
  const wind = Object.fromEntries(LEVELS.map((l) => [l, { u: series(), v: series() }])) as WindGrid['wind'];
  const gust = series();
  const pressure = series();
  const precip = series();
  const cape = Array.from({ length: nt }, () => new Float32Array(n).fill(0));

  responses.forEach((res, k) => {
    const byTime = new Map<number, MetStep>();
    for (const s of res.properties?.timeseries ?? []) byTime.set(Date.parse(s.time), s);
    const latSign = lats[Math.floor(k / nx)] >= 0 ? 1 : -1;

    for (let t = 0; t < nt; t++) {
      const step = byTime.get(times[t]) ?? res.properties?.timeseries?.[t];
      const det = step?.data?.instant?.details;
      if (!det) continue;
      const spdMph = typeof det.wind_speed === 'number' ? det.wind_speed * MS_TO_MPH : NaN;
      const dir = typeof det.wind_from_direction === 'number' ? det.wind_from_direction : NaN;
      if (spdMph === spdMph && dir === dir) {
        for (const lvl of LEVELS) {
          const p = PROFILE[lvl];
          const { u, v } = windToUV(spdMph * p.mult, (dir + latSign * p.veerDeg + 360) % 360);
          wind[lvl].u[t][k] = u;
          wind[lvl].v[t][k] = v;
        }
        gust[t][k] = typeof det.wind_speed_of_gust === 'number' ? det.wind_speed_of_gust * MS_TO_MPH : spdMph * 1.35;
      }
      if (typeof det.air_pressure_at_sea_level === 'number') {
        pressure[t][k] = det.air_pressure_at_sea_level;
      }
      const p1 = step?.data?.next_1_hours?.details?.precipitation_amount;
      const p6 = step?.data?.next_6_hours?.details?.precipitation_amount;
      precip[t][k] = typeof p1 === 'number' ? p1 : typeof p6 === 'number' ? p6 / 6 : 0;
    }
  });

  return { lats, lons, nx, ny, times, wind, gust, pressure, precip, cape };
}

export async function fetchMetNorwayBackupGrid(
  bounds: { south: number; north: number; ny: number; west: number; east: number; nx: number },
  signal?: AbortSignal,
  maxSteps = 27,
): Promise<WindGrid> {
  const { lats, lons } = buildAxes(bounds.south, bounds.north, bounds.ny, bounds.west, bounds.east, bounds.nx);
  const pts = gridPoints(lats, lons);
  // The raw MET responses are cached; maxSteps only affects parsing, so it is not part of the key.
  const cacheKey = `met-backup:${bounds.south},${bounds.north},${bounds.ny},${bounds.west},${bounds.east},${bounds.nx}`;

  const res = await cachedJsonFetch(
    cacheKey,
    async () => {
      const out: MetResponse[] = new Array(pts.length);
      const BATCH = 7;
      for (let i = 0; i < pts.length; i += BATCH) {
        if (signal?.aborted) throw new Error('aborted');
        const slice = pts.slice(i, i + BATCH);
        const chunk = await Promise.all(
          slice.map(async (p) => {
            const url = `${MET_NORWAY_ENDPOINT}?lat=${p.lat.toFixed(2)}&lon=${p.lon.toFixed(2)}`;
            const r = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer', signal });
            if (!r.ok) throw new Error(`MET HTTP ${r.status}`);
            return (await r.json()) as MetResponse;
          }),
        );
        chunk.forEach((c, idx) => {
          out[i + idx] = c;
        });
      }
      return out;
    },
    (raw) => parseMetNorwayGrid(raw as MetResponse[], lats, lons, maxSteps),
    { freshTtlMs: 15 * 60_000, signal },
  );
  return res.value;
}

/**
 * One MET Norway point expanded over a coarse 2x2 box. Used only for the
 * plume fallback: a spatially uniform but time-varying wind is a safer
 * screening approximation than interpolating a 5x7 CONUS grid, which can
 * cancel the local flow (e.g. northerly and southerly corners averaging to
 * westerly).
 */
export async function fetchMetNorwayPointGrid(
  lat: number,
  lon: number,
  bounds: { south: number; north: number; west: number; east: number },
  signal?: AbortSignal,
  maxSteps = 120,
): Promise<WindGrid> {
  const point = await fetchMetNorwayBackupGrid(
    { south: lat, north: lat, ny: 1, west: lon, east: lon, nx: 1 },
    signal,
    maxSteps,
  );
  const lats = [bounds.south, bounds.north];
  const lons = [bounds.west, bounds.east];
  const nx = lons.length;
  const ny = lats.length;
  const n = nx * ny;
  const rep = (series: Float32Array[]) =>
    series.map((s) => {
      const out = new Float32Array(n);
      out.fill(s[0]);
      return out;
    });
  return {
    lats,
    lons,
    nx,
    ny,
    times: point.times,
    wind: Object.fromEntries(LEVELS.map((l) => [l, { u: rep(point.wind[l].u), v: rep(point.wind[l].v) }])) as WindGrid['wind'],
    gust: rep(point.gust),
    pressure: rep(point.pressure),
    precip: rep(point.precip),
    cape: rep(point.cape),
  };
}
