import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cachedJsonFetch, clearWindMemCacheForTests, fetchMetNorwayPointGrid, parseMetNorwayGrid } from './windCache';

describe('cachedJsonFetch', () => {
  beforeEach(() => clearWindMemCacheForTests());

  it('deduplicates concurrent requests and serves fresh cache without re-fetching', async () => {
    let calls = 0;
    const fetcher = async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 15));
      return { n: calls };
    };
    const [a, b] = await Promise.all([
      cachedJsonFetch('k1', fetcher, (x) => x as { n: number }, { freshTtlMs: 60_000 }),
      cachedJsonFetch('k1', fetcher, (x) => x as { n: number }, { freshTtlMs: 60_000 }),
    ]);
    expect(calls).toBe(1);
    expect(a.value.n).toBe(1);
    expect(b.value.n).toBe(1);

    const c = await cachedJsonFetch('k1', fetcher, (x) => x as { n: number }, { freshTtlMs: 60_000 });
    expect(calls).toBe(1);
    expect(c.fromCache).toBe('fresh');
  });

  it('falls back to stale cached forecast cube when Open-Meteo returns HTTP 429', async () => {
    let shouldFail = false;
    const fetcher = async () => {
      if (shouldFail) throw new Error('HTTP 429 – Hourly API request limit exceeded');
      return { ok: 42 };
    };
    const first = await cachedJsonFetch('k2', fetcher, (x) => x as { ok: number }, { freshTtlMs: 60_000 });
    expect(first.value.ok).toBe(42);

    shouldFail = true;
    const fallback = await cachedJsonFetch('k2', fetcher, (x) => x as { ok: number }, { freshTtlMs: 60_000, force: true });
    expect(fallback.fromCache).toBe('stale');
    expect(fallback.value.ok).toBe(42);
  });

  it('lets a caller override the age test with a cycle predicate', async () => {
    let calls = 0;
    const fetcher = async () => {
      calls += 1;
      return { n: calls };
    };
    const key = 'k3';
    await cachedJsonFetch(key, fetcher, (x) => x as { n: number }, { isFresh: () => true });
    const second = await cachedJsonFetch(key, fetcher, (x) => x as { n: number }, { isFresh: () => true });
    // Predicate wins over any wall-clock TTL, so the single fetch is reused.
    expect(calls).toBe(1);
    expect(second.fromCache).toBe('fresh');

    const third = await cachedJsonFetch(key, fetcher, (x) => x as { n: number }, {
      freshTtlMs: 60 * 60_000,
      isFresh: () => false,
    });
    expect(calls).toBe(2);
    expect(third.fromCache).toBe(false);
  });
});

describe('parseMetNorwayGrid', () => {
  it('parses MET Norway compact forecast points into a multi-level WindGrid', () => {
    const sample = {
      properties: {
        timeseries: [
          {
            time: '2026-11-23T03:00:00Z',
            data: {
              instant: { details: { air_pressure_at_sea_level: 1018.4, wind_from_direction: 270, wind_speed: 10 } },
              next_1_hours: { details: { precipitation_amount: 0.4 } },
            },
          },
        ],
      },
    };
    const grid = parseMetNorwayGrid([sample, sample, sample, sample], [35, 40], [-95, -90]);
    expect(grid.nx).toBe(2);
    expect(grid.ny).toBe(2);
    expect(grid.times).toHaveLength(1);
    // Westerly wind (from 270°) blows eastward (+u > 0).
    expect(grid.wind['10m'].u[0][0]).toBeCloseTo(22.369, 2);
    expect(grid.wind['250'].u[0][0]).toBeGreaterThan(grid.wind['10m'].u[0][0]);
    expect(grid.pressure[0][0]).toBeCloseTo(1018.4, 2);
  });
});

describe('fetchMetNorwayPointGrid', () => {
  beforeEach(() => {
    clearWindMemCacheForTests();
    vi.restoreAllMocks();
  });

  it('expands one source column across the fallback bounds', async () => {
    const sample = {
      properties: {
        timeseries: [
          {
            time: '2026-11-23T03:00:00Z',
            data: {
              instant: { details: { air_pressure_at_sea_level: 1018.4, wind_from_direction: 270, wind_speed: 10 } },
            },
          },
        ],
      },
    };
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(sample), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const grid = await fetchMetNorwayPointGrid(40.83, -91.28, { south: 24, north: 50, west: -125, east: -66 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(grid.nx).toBe(2);
    expect(grid.ny).toBe(2);
    expect(grid.lats).toEqual([24, 50]);
    expect(grid.lons).toEqual([-125, -66]);
    expect(grid.times).toHaveLength(1);
    // The same westerly source wind is present at every corner.
    for (const u of grid.wind['10m'].u[0]) expect(u).toBeCloseTo(22.369, 2);
    vi.unstubAllGlobals();
  });
});
