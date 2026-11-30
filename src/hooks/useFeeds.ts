// Loads every live feed independently and keeps it fresh.
// Radar: 2 min. NWS/SPC: 5 min. GFS: 60 min. Plume cube: 3 h (one GFS cycle).
// AQ meters: 10 min, and only while the AQ layer or the plume is on.
// Plume-only: ECMWF + GEM ensemble cubes (one cycle, 3 h poll) and IEM ASOS
// airport winds (10 min poll, 5 min cache).
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  fetchAirQuality,
  fetchAlerts,
  fetchAsosWinds,
  fetchEnsembleGrids,
  fetchMicroGrid,
  fetchNationalGrid,
  fetchPlumeGrid,
  fetchRainViewer,
  fetchSpc,
  type AlertCollection,
  type EnsembleGrids,
  type PlumeGridBundle,
  type RadarFrame,
  type SpcCollection,
} from '../api/feeds';
import type { WindGrid } from '../lib/grid';
import type { AqStation } from '../lib/airQuality';
import type { LatLon } from '../lib/geo';
import type { AsosWindObs } from '../lib/asosWinds';
import { plumeArchiveKey } from '../lib/windCache';

export type FeedKey = 'gfs' | 'micro' | 'nexrad' | 'rainviewer' | 'nws' | 'spc' | 'plume' | 'aq' | 'ensemble' | 'asos';
export type FeedState = 'idle' | 'loading' | 'ok' | 'error';

export interface FeedStatus {
  state: FeedState;
  updatedAt: number | null;
  error?: string;
  detail?: string;
}

export const FEED_LABELS: Record<FeedKey, string> = {
  gfs: 'GFS',
  micro: 'EYE GRID',
  nexrad: 'NEXRAD',
  rainviewer: 'RADAR LOOP',
  nws: 'NWS',
  spc: 'SPC',
  plume: 'PLUME',
  aq: 'AQ METERS',
  ensemble: 'ECMWF+GEM',
  asos: 'AIRPORT WINDS',
};

export const RADAR_REFRESH_MS = 2 * 60_000;
export const DATA_REFRESH_MS = 5 * 60_000;
/** GFS only republishes every 6h; an hour of polling is already generous. */
export const GFS_REFRESH_MS = 60 * 60_000;
export const PLUME_REFRESH_MS = 3 * 3_600_000;
/** AirFire PM2.5 exports update hourly; 10 min is polite and still timely. */
export const AQ_REFRESH_MS = 10 * 60_000;
/** IEM ASOS currents: METARs land hourly (specials in between); 10 min is polite. */
export const ASOS_REFRESH_MS = 10 * 60_000;

type Statuses = Record<FeedKey, FeedStatus>;
const initial = (): Statuses => ({
  gfs: { state: 'idle', updatedAt: null },
  micro: { state: 'idle', updatedAt: null },
  nexrad: { state: 'idle', updatedAt: null },
  rainviewer: { state: 'idle', updatedAt: null },
  nws: { state: 'idle', updatedAt: null },
  spc: { state: 'idle', updatedAt: null },
  plume: { state: 'idle', updatedAt: null },
  aq: { state: 'idle', updatedAt: null },
  ensemble: { state: 'idle', updatedAt: null },
  asos: { state: 'idle', updatedAt: null },
});

export function useFeeds() {
  const [grid, setGrid] = useState<WindGrid | null>(null);
  const [frames, setFrames] = useState<RadarFrame[]>([]);
  const [alerts, setAlerts] = useState<AlertCollection | null>(null);
  const [spc, setSpc] = useState<SpcCollection | null>(null);
  const [status, setStatus] = useState<Statuses>(initial);
  /** Cache-buster for live NEXRAD tiles, bumped on every radar refresh. */
  const [radarStamp, setRadarStamp] = useState(() => Math.floor(Date.now() / 1000));
  const inflight = useRef<Partial<Record<FeedKey, AbortController>>>({});

  const patch = useCallback((k: FeedKey, s: Partial<FeedStatus>) => {
    setStatus((prev) => ({ ...prev, [k]: { ...prev[k], ...s } }));
  }, []);

  const run = useCallback(
    async <T,>(k: FeedKey, fn: (sig: AbortSignal) => Promise<T>, apply: (v: T) => void, detail?: (v: T) => string) => {
      inflight.current[k]?.abort();
      const ctl = new AbortController();
      inflight.current[k] = ctl;
      patch(k, { state: 'loading' });
      try {
        const v = await fn(ctl.signal);
        if (ctl.signal.aborted) return;
        apply(v);
        patch(k, { state: 'ok', updatedAt: Date.now(), error: undefined, detail: detail?.(v) });
      } catch (e) {
        if (ctl.signal.aborted) return;
        patch(k, { state: 'error', error: (e as Error).message || 'failed' });
      }
    },
    [patch],
  );

  const loadGfs = useCallback(
    (force = false) =>
      run(
        'gfs',
        (sig) => fetchNationalGrid(sig, force),
        (m) => setGrid(m.grid),
        (m) => `${m.grid.nx * m.grid.ny} pts · ${m.grid.times.length} h${m.note ? ` · ${m.note}` : ''}`,
      ),
    [run],
  );
  const loadNws = useCallback(
    () => run('nws', fetchAlerts, setAlerts, (a) => `${a.features.length} active alerts`),
    [run],
  );
  const loadSpc = useCallback(
    () => run('spc', fetchSpc, setSpc, (s) => `${s.features.length} outlook areas`),
    [run],
  );
  const loadRadar = useCallback(() => {
    setRadarStamp(Math.floor(Date.now() / 1000));
    return run('rainviewer', fetchRainViewer, setFrames, (f) => `${f.length} frames`);
  }, [run]);

  const refreshAlerts = useCallback(() => {
    loadNws();
    loadSpc();
  }, [loadNws, loadSpc]);

  const refreshAll = useCallback(
    (force = false) => {
      loadGfs(force);
      refreshAlerts();
      loadRadar();
    },
    [loadGfs, refreshAlerts, loadRadar],
  );

  // Initial load + refresh daemon.
  useEffect(() => {
    refreshAll(false);
    const last = { radar: Date.now(), data: Date.now(), gfs: Date.now() };
    const tick = setInterval(() => {
      if (document.hidden) return;
      const now = Date.now();
      if (now - last.radar >= RADAR_REFRESH_MS) {
        last.radar = now;
        loadRadar();
      }
      if (now - last.data >= DATA_REFRESH_MS) {
        last.data = now;
        refreshAlerts();
      }
      if (now - last.gfs >= GFS_REFRESH_MS) {
        last.gfs = now;
        loadGfs(false);
      }
    }, 5_000);
    const onVis = () => {
      if (document.hidden) return;
      const now = Date.now();
      if (now - last.radar >= RADAR_REFRESH_MS) {
        last.radar = now;
        loadRadar();
      }
      if (now - last.data >= DATA_REFRESH_MS) {
        last.data = now;
        refreshAlerts();
      }
      if (now - last.gfs >= GFS_REFRESH_MS) {
        last.gfs = now;
        loadGfs(false);
      }
    };
    document.addEventListener('visibilitychange', onVis);
    const flights = inflight.current;
    return () => {
      clearInterval(tick);
      document.removeEventListener('visibilitychange', onVis);
      Object.values(flights).forEach((c) => c?.abort());
    };
  }, [refreshAll, refreshAlerts, loadGfs, loadRadar]);

  const manualRefresh = useCallback(() => refreshAll(true), [refreshAll]);

  return { grid, frames, alerts, spc, status, patch, radarStamp, refreshAll: manualRefresh };
}

/** High-res 7x7 micro-grid around the locked eye. Refetches when the eye moves > 0.35° or hourly. */
export function useMicroGrid(eye: LatLon | null, patch: (k: FeedKey, s: Partial<FeedStatus>) => void, refreshKey: number) {
  const [micro, setMicro] = useState<WindGrid | null>(null);
  const qLat = eye ? Math.round(eye.lat / 0.35) * 0.35 : null;
  const qLon = eye ? Math.round(eye.lon / 0.35) * 0.35 : null;
  const [tick, setTick] = useState(0);
  const prevKey = useRef<string | null>(null);
  const prevRefresh = useRef(refreshKey);

  useEffect(() => {
    if (qLat === null || qLon === null) return;
    const id = setInterval(() => !document.hidden && setTick((x) => x + 1), GFS_REFRESH_MS);
    return () => clearInterval(id);
  }, [qLat, qLon]);

  useEffect(() => {
    if (qLat === null || qLon === null) {
      prevKey.current = null;
      setMicro(null);
      patch('micro', { state: 'idle', detail: undefined, error: undefined });
      return;
    }
    const cellKey = `${qLat.toFixed(2)},${qLon.toFixed(2)}`;
    const cellChanged = prevKey.current !== null && prevKey.current !== cellKey;
    const forced = refreshKey !== prevRefresh.current;
    prevRefresh.current = refreshKey;
    if (cellChanged) setMicro(null);
    const delay = cellChanged ? 220 : 0;
    prevKey.current = cellKey;

    const ctl = new AbortController();
    patch('micro', { state: 'loading' });
    const timer = window.setTimeout(() => {
      fetchMicroGrid(Math.round(qLat * 100) / 100, Math.round(qLon * 100) / 100, ctl.signal, forced)
        .then((m) => {
          if (ctl.signal.aborted) return;
          setMicro(m.grid);
          patch('micro', {
            state: 'ok',
            updatedAt: Date.now(),
            error: undefined,
            detail: `${m.grid.nx * m.grid.ny} pts${m.note ? ` · ${m.note}` : ' · 0.7°'}`,
          });
        })
        .catch((e: Error) => {
          if (ctl.signal.aborted) return;
          setMicro(null);
          patch('micro', { state: 'error', error: e.message });
        });
    }, delay);
    return () => {
      window.clearTimeout(timer);
      ctl.abort();
    };
  }, [qLat, qLon, tick, refreshKey, patch]);

  return micro;
}

/**
 * 10-day North-America wind grid for the plume, plus a 7x7 near-source
 * micro-grid. Loaded only when the plume layer is enabled, then cached until
 * the user refreshes or moves the plume source. `releaseMs` lets the fetch
 * archive a release-day copy of the cube, and replay it once the release is
 * older than the live 7-day analysis window.
 */
export function usePlumeGrid(
  enabled: boolean,
  source: LatLon,
  patch: (k: FeedKey, s: Partial<FeedStatus>) => void,
  refreshKey: number,
  releaseMs?: number,
  /** Re-read (cache / archive first, never forced) when this changes, e.g. after a case import. */
  reloadKey = 0,
) {
  const [grid, setGrid] = useState<PlumeGridBundle | null>(null);
  const prevRefresh = useRef(refreshKey);
  const releaseRef = useRef(releaseMs);
  releaseRef.current = releaseMs;
  const sLat = Math.round(source.lat * 20) / 20;
  const sLon = Math.round(source.lon * 20) / 20;
  // Hour-quantised so dragging the release picker does not reload per minute,
  // paired with the exact UTC archive key so 23:30..23:59Z never crosses midnight.
  const validRelease = releaseMs !== undefined && Number.isFinite(releaseMs);
  const releaseH = validRelease ? Math.round(releaseMs / 3_600_000) : null;
  const releaseDay = validRelease ? plumeArchiveKey(releaseMs) : '';

  useEffect(() => {
    if (!enabled) {
      patch('plume', { state: 'idle', error: undefined, detail: undefined });
      return;
    }
    let ctl = new AbortController();
    const load = (force: boolean) => {
      ctl.abort();
      ctl = new AbortController();
      const signal = ctl.signal;
      const exactReleaseMs = releaseRef.current !== undefined && Number.isFinite(releaseRef.current) ? releaseRef.current : undefined;
      patch('plume', { state: 'loading', error: undefined });
      fetchPlumeGrid(signal, force, { lat: sLat, lon: sLon }, exactReleaseMs)
        .then((g) => {
          if (signal.aborted) return;
          setGrid(g);
          patch('plume', {
            state: 'ok',
            updatedAt: Date.now(),
            error: undefined,
            detail: `${g.grid.nx * g.grid.ny} pts${g.micro ? ` + ${g.micro.nx * g.micro.ny} near-source` : ''}${g.note ? ` · ${g.note}` : ''}`,
          });
        })
        .catch((e: Error) => {
          if (signal.aborted) return;
          patch('plume', { state: 'error', error: e.message });
        });
    };
    const forced = refreshKey !== prevRefresh.current;
    prevRefresh.current = refreshKey;
    load(forced);
    const id = window.setInterval(() => {
      // TTL decides; forcing here would refetch an identical GFS cycle.
      if (!document.hidden) load(false);
    }, PLUME_REFRESH_MS);
    return () => {
      window.clearInterval(id);
      ctl.abort();
    };
  }, [enabled, sLat, sLon, refreshKey, patch, releaseH, releaseDay, reloadKey]);

  return grid;
}

/**
 * Ground PM2.5 meters (EPA AirNow + Clarity sensors). Fetches nothing until
 * `enabled` (AQ layer or plume on), then refreshes every 10 min while the tab
 * is visible. A changed `refreshKey` (manual refresh) bypasses the local cache.
 */
export function useAirQuality(
  enabled: boolean,
  patch: (k: FeedKey, s: Partial<FeedStatus>) => void,
  refreshKey: number,
) {
  const [stations, setStations] = useState<AqStation[] | null>(null);
  const prevRefresh = useRef(refreshKey);

  useEffect(() => {
    const forced = refreshKey !== prevRefresh.current;
    prevRefresh.current = refreshKey;
    if (!enabled) {
      patch('aq', { state: 'idle', error: undefined, detail: undefined });
      return;
    }
    let ctl = new AbortController();
    let last = 0;
    const load = (force: boolean) => {
      ctl.abort();
      ctl = new AbortController();
      const signal = ctl.signal;
      last = Date.now();
      patch('aq', { state: 'loading', error: undefined });
      fetchAirQuality(signal, force)
        .then((list) => {
          if (signal.aborted) return;
          setStations(list);
          const airnow = list.filter((s) => s.network === 'airnow').length;
          patch('aq', {
            state: 'ok',
            updatedAt: Date.now(),
            error: undefined,
            detail: `${airnow} AirNow + ${list.length - airnow} Clarity`,
          });
        })
        .catch((e: Error) => {
          if (signal.aborted) return;
          patch('aq', { state: 'error', error: e.message });
        });
    };
    load(forced);
    const id = window.setInterval(() => {
      if (!document.hidden && Date.now() - last >= AQ_REFRESH_MS) load(false);
    }, 30_000);
    const onVis = () => {
      if (!document.hidden && Date.now() - last >= AQ_REFRESH_MS) load(false);
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVis);
      ctl.abort();
    };
  }, [enabled, refreshKey, patch]);

  return stations;
}

/**
 * On-demand ECMWF IFS + CMC GEM wind cubes (77-node grid + 9-node source
 * micro-grid) for the multi-model plume check. Fetches nothing until `enabled`
 * (plume AND multi-model toggle on), then keeps one copy per model cycle.
 */
export function useEnsembleGrids(
  enabled: boolean,
  source: LatLon,
  patch: (k: FeedKey, s: Partial<FeedStatus>) => void,
  refreshKey: number,
) {
  const [grids, setGrids] = useState<EnsembleGrids | null>(null);
  const prevRefresh = useRef(refreshKey);
  const sLat = Math.round(source.lat * 20) / 20;
  const sLon = Math.round(source.lon * 20) / 20;

  useEffect(() => {
    const forced = refreshKey !== prevRefresh.current;
    prevRefresh.current = refreshKey;
    if (!enabled) {
      patch('ensemble', { state: 'idle', error: undefined, detail: undefined });
      return;
    }
    let ctl = new AbortController();
    const load = (force: boolean) => {
      ctl.abort();
      ctl = new AbortController();
      const signal = ctl.signal;
      patch('ensemble', { state: 'loading', error: undefined });
      fetchEnsembleGrids(signal, force, { lat: sLat, lon: sLon })
        .then((g) => {
          if (signal.aborted) return;
          setGrids(g);
          const got = [g.ecmwf ? 'ECMWF' : null, g.gem ? 'GEM' : null].filter(Boolean);
          if (got.length === 0) {
            patch('ensemble', { state: 'error', error: 'ECMWF and GEM unavailable' });
            return;
          }
          patch('ensemble', {
            state: 'ok',
            updatedAt: Date.now(),
            error: undefined,
            detail: `${got.join(' + ')} · 77+9 pts each${got.length < 2 ? ' · one model unavailable' : ''}`,
          });
        })
        .catch((e: Error) => {
          if (signal.aborted) return;
          patch('ensemble', { state: 'error', error: e.message });
        });
    };
    load(forced);
    const id = window.setInterval(() => {
      // Cycle-keyed cache decides; never force a repeat of the same run.
      if (!document.hidden) load(false);
    }, PLUME_REFRESH_MS);
    return () => {
      window.clearInterval(id);
      ctl.abort();
    };
  }, [enabled, sLat, sLon, refreshKey, patch]);

  return enabled ? grids : null;
}

/**
 * Live IEM ASOS airport surface winds for the given `<ST>_ASOS` networks.
 * Fetches nothing until `enabled` (plume on). `networks` should be a stable,
 * sorted list: the effect re-runs only when its joined key changes.
 */
export function useAsosWinds(
  enabled: boolean,
  networks: readonly string[],
  patch: (k: FeedKey, s: Partial<FeedStatus>) => void,
  refreshKey: number,
) {
  const [obs, setObs] = useState<AsosWindObs[] | null>(null);
  const netKey = networks.join(',');

  useEffect(() => {
    if (!enabled || !netKey) {
      patch('asos', { state: 'idle', error: undefined, detail: undefined });
      return;
    }
    const nets = netKey.split(',');
    let ctl = new AbortController();
    let last = 0;
    const load = () => {
      ctl.abort();
      ctl = new AbortController();
      const signal = ctl.signal;
      last = Date.now();
      patch('asos', { state: 'loading', error: undefined });
      fetchAsosWinds(nets, signal)
        .then((list) => {
          if (signal.aborted) return;
          setObs(list);
          patch('asos', {
            state: 'ok',
            updatedAt: Date.now(),
            error: undefined,
            detail: `${list.length} airports · ${nets.map((n) => n.replace('_ASOS', '')).join(' ')}`,
          });
        })
        .catch((e: Error) => {
          if (signal.aborted) return;
          patch('asos', { state: 'error', error: e.message });
        });
    };
    load();
    const id = window.setInterval(() => {
      if (!document.hidden && Date.now() - last >= ASOS_REFRESH_MS) load();
    }, 30_000);
    return () => {
      window.clearInterval(id);
      ctl.abort();
    };
    // refreshKey: a manual refresh refetches (the 5 min cache still applies).
  }, [enabled, netKey, refreshKey, patch]);

  return enabled ? obs : null;
}
