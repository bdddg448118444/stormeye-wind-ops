// fetchPlumeGrid: release-day archive is written while the live cube covers
// the release, and replayed once the live window has moved past it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchAsosWinds, fetchEnsembleGrids, fetchPlumeGrid } from './feeds';
import { clearWindMemCacheForTests, hasCacheEntry, loadPlumeArchive, plumeArchiveKey, updatePlumeArchiveObs } from '../lib/windCache';

const HOUR = 3_600_000;
const RELEASE = Date.UTC(2026, 11, 1, 15);
const SOURCE = { lat: 40.85, lon: -91.3 };

/** Fake Open-Meteo: every requested point gets the same hourly series from `t0`. */
function openMeteo(t0: number, hours: number, calls: string[]) {
  return async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    const q = new URL(url).searchParams;
    const n = (q.get('latitude') ?? '').split(',').length;
    const vars = (q.get('hourly') ?? '').split(',');
    const time = Array.from({ length: hours }, (_, i) => new Date(t0 + i * HOUR).toISOString().slice(0, 16));
    const hourly: Record<string, unknown[]> = { time };
    for (const v of vars) hourly[v] = time.map(() => (v.startsWith('wind_direction') ? 270 : v === 'precipitation' ? 0.5 : 10));
    const body = Array.from({ length: n }, () => ({ utc_offset_seconds: 0, hourly }));
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
}

describe('fetchPlumeGrid archive', () => {
  beforeEach(() => clearWindMemCacheForTests());
  afterEach(() => vi.unstubAllGlobals());

  it('archives while covered, then replays the archive after the live window moves on', async () => {
    const calls: string[] = [];
    // Live cube covering the release day.
    vi.stubGlobal('fetch', openMeteo(RELEASE - 30 * HOUR, 240, calls));
    const live = await fetchPlumeGrid(undefined, true, SOURCE, RELEASE);
    expect(live.archived).toBeFalsy();
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((u) => u.includes('precipitation'))).toBe(true);
    expect(calls.every((u) => u.includes('shortwave_radiation') && u.includes('vertical_velocity_850hPa'))).toBe(true);
    expect(calls.every((u) => u.includes('snowfall'))).toBe(true);
    expect(live.grid.snowfall).toBeDefined();
    expect(live.grid.nx * live.grid.ny).toBe(198);
    expect(live.grid.nx).toBe(18);
    expect(live.grid.ny).toBe(11);
    expect(live.grid.shortwave?.[0][0]).toBeCloseTo(10, 5);
    expect(live.grid.cloudCover).toBeDefined();
    expect(live.grid.w850).toBeDefined();
    await new Promise((r) => setTimeout(r, 0));
    expect(await hasCacheEntry(plumeArchiveKey(RELEASE))).toBe(true);

    // Ten days later: the live cube starts after the release.
    vi.stubGlobal('fetch', openMeteo(RELEASE + 8 * 24 * HOUR, 240, []));
    const later = await fetchPlumeGrid(undefined, true, SOURCE, RELEASE);
    expect(later.archived).toBe(true);
    expect(later.note).toContain('archived wind');
    expect(later.grid.times[0]).toBeLessThanOrEqual(RELEASE);
    expect(later.grid.times[later.grid.times.length - 1]).toBeGreaterThan(RELEASE + 100 * HOUR);
    expect(later.micro).not.toBeNull();
    // Precipitation survives the archive round trip.
    expect(later.grid.precip[0][0]).toBeCloseTo(0.5, 5);
  });

  it('stores a v2 archive with release + source, and replays frozen observations after the live week', async () => {
    vi.stubGlobal('fetch', openMeteo(RELEASE - 30 * HOUR, 240, []));
    await fetchPlumeGrid(undefined, true, SOURCE, RELEASE);
    await new Promise((r) => setTimeout(r, 0));
    const key = plumeArchiveKey(RELEASE);
    const stored = await loadPlumeArchive(key);
    expect(stored?.v).toBe(2);
    expect(stored?.releaseMs).toBe(RELEASE);
    expect(stored?.expiresAt).toBe((stored?.savedAt ?? 0) + 90 * 24 * HOUR);
    const anchor = {
      kind: 'radar' as const,
      label: 'echo',
      timeMs: RELEASE + 3 * HOUR,
      group: 'radar',
      obs: { lat: 40.5, lon: -91 },
      model: { lat: 40.6, lon: -91.1 },
      weight: 0.5,
      maxKm: 50,
      obsKm: 14,
      bearing: 150,
    };
    const bias = { biasU: 1, biasV: 0.5, stationCount: 3, nowMs: RELEASE + 20 * HOUR };
    expect(await updatePlumeArchiveObs(key, { anchors: [anchor], asosBias: bias, savedAt: RELEASE + 20 * HOUR })).toBe(true);

    // A newer GFS cycle re-archives the wind but keeps the frozen observations.
    vi.stubGlobal('fetch', openMeteo(RELEASE - 24 * HOUR, 240, []));
    await fetchPlumeGrid(undefined, true, SOURCE, RELEASE);
    await new Promise((r) => setTimeout(r, 0));
    expect((await loadPlumeArchive(key))?.savedObs?.anchors).toHaveLength(1);

    vi.stubGlobal('fetch', openMeteo(RELEASE + 8 * 24 * HOUR, 240, []));
    const later = await fetchPlumeGrid(undefined, true, SOURCE, RELEASE);
    expect(later.archived).toBe(true);
    expect(later.savedObs?.anchors).toEqual([anchor]);
    expect(later.savedObs?.asosBias).toEqual(bias);
  });

  it('serves the live cube when no archive exists', async () => {
    vi.stubGlobal('fetch', openMeteo(RELEASE + 8 * 24 * HOUR, 240, []));
    const res = await fetchPlumeGrid(undefined, true, SOURCE, RELEASE);
    expect(res.archived).toBeFalsy();
    expect(res.grid.times[0]).toBeGreaterThan(RELEASE);
  });

  it('archives a newly selected release date from the cached cube with zero extra network calls', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', openMeteo(RELEASE - 72 * HOUR, 240, calls));
    await fetchPlumeGrid(undefined, true, SOURCE, RELEASE);
    await new Promise((r) => setTimeout(r, 0));
    const initialCalls = calls.length;
    expect(await hasCacheEntry(plumeArchiveKey(RELEASE))).toBe(true);

    // Switch to 2 days earlier while the 14-day cube is still fresh in cache.
    const earlier = RELEASE - 48 * HOUR;
    expect(await hasCacheEntry(plumeArchiveKey(earlier))).toBe(false);
    const second = await fetchPlumeGrid(undefined, false, SOURCE, earlier);
    await new Promise((r) => setTimeout(r, 0));
    expect(calls.length).toBe(initialCalls);
    expect(second.archived).toBeFalsy();
    expect(await hasCacheEntry(plumeArchiveKey(earlier))).toBe(true);
  });
});

describe('fetchEnsembleGrids', () => {
  beforeEach(() => clearWindMemCacheForTests());
  afterEach(() => vi.unstubAllGlobals());

  it('fetches 77+9 node ECMWF + GEM cubes through Open-Meteo and parses both', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', openMeteo(RELEASE - 30 * HOUR, 240, calls));
    const g = await fetchEnsembleGrids(undefined, true);
    expect(calls.length).toBeGreaterThanOrEqual(4);
    expect(calls.some((u) => u.startsWith('https://api.open-meteo.com/v1/ecmwf?'))).toBe(true);
    expect(calls.some((u) => u.startsWith('https://api.open-meteo.com/v1/gem?'))).toBe(true);
    expect(g.ecmwf?.nx).toBe(11);
    expect(g.ecmwf?.ny).toBe(7);
    expect((g.gem?.nx ?? 0) * (g.gem?.ny ?? 0)).toBe(77);
    expect((g.ecmwfMicro?.nx ?? 0) * (g.ecmwfMicro?.ny ?? 0)).toBe(9);
    // ECMWF 100 m wind fills the 80 m slot.
    expect(g.ecmwf?.wind['80m'].u[0][0]).toBeCloseTo(10, 3);
  });

  it('fails soft per model', async () => {
    const ok = openMeteo(RELEASE - 30 * HOUR, 240, []);
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) =>
      String(input).includes('/v1/gem?') ? new Response('{}', { status: 500 }) : ok(input),
    );
    const g = await fetchEnsembleGrids(undefined, true);
    expect(g.ecmwf).not.toBeNull();
    expect(g.gem).toBeNull();
  });
});

describe('fetchAsosWinds', () => {
  beforeEach(() => clearWindMemCacheForTests());
  afterEach(() => vi.unstubAllGlobals());

  const row = (station: string, minsAgo: number, sknt: number) => ({
    station,
    name: station,
    state: 'IA',
    lat: 40.8,
    lon: -91.1,
    drct: 270,
    sknt,
    utc_valid: new Date(Date.now() - minsAgo * 60_000).toISOString().slice(0, 19) + 'Z',
  });

  it('fetches every network from IEM, de-duplicates stations keeping the freshest report', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      const net = new URL(url).searchParams.get('network');
      const data = net === 'IA_ASOS' ? [row('KBRL', 50, 8), row('KDSM', 10, 12)] : [row('KBRL', 5, 15)];
      return new Response(JSON.stringify({ data }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    const obs = await fetchAsosWinds(['IA_ASOS', 'IL_ASOS', 'IA_ASOS', 'bogus']);
    expect(calls).toHaveLength(2);
    expect(calls.every((u) => u.startsWith('https://mesonet.agron.iastate.edu/api/1/currents.json?network='))).toBe(true);
    expect(obs.map((o) => o.station).sort()).toEqual(['KBRL', 'KDSM']);
    expect(obs.find((o) => o.station === 'KBRL')?.speedKt).toBe(15);
  });

  it('throws only when every network failed', async () => {
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 503 }));
    await expect(fetchAsosWinds(['IA_ASOS'])).rejects.toThrow('IA_ASOS');
    expect(await fetchAsosWinds([])).toEqual([]);
  });
});
