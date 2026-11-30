import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import MapView, { type EyeMarkerState, type MapApi, type TargetFeature } from './components/MapView';
import TopBar from './components/TopBar';
import LeftDeck, { type DetectedItem } from './components/LeftDeck';
import RightDeck, { type LockedEyeView } from './components/RightDeck';
import Timeline from './components/Timeline';
import {
  FEED_LABELS,
  useAirQuality,
  useAsosWinds,
  useEnsembleGrids,
  useFeeds,
  useMicroGrid,
  usePlumeGrid,
  type FeedKey,
} from './hooks/useFeeds';
import { asosNetworksNear, computeAsosWindBias, MIN_ASOS_STATIONS } from './lib/asosWinds';
import {
  buildEnsembleGeoJson,
  computeEnsembleTrack,
  summarizeEnsembleAt,
  type EnsembleMember,
} from './lib/ensemble';
import { buildAqGeoJson, summarizeDownwindAq } from './lib/airQuality';
import { useStates } from './hooks/useStates';
import { useRadarEcho } from './hooks/useRadarEcho';
import { useTimeline } from './hooks/useTimeline';
import { BlendedSampler, buildFrameField, LEVEL_INFO, timeSlice, type LevelKey } from './lib/grid';
import { buildForecastCells } from './lib/forecast';
import { scanGridVortices, snapToEye, vorticityAt, type VortexCandidate } from './lib/vorticity';
import { buildCone, computeTrack, positionAt, waypoints as pickWaypoints, type TrackMode, type TrackPoint } from './lib/trajectory';
import {
  IAAAP_SOURCE,
  PLUME_MAX_H,
  PLUME_RELEASE_MS,
  IAAAP_TIME_ZONE,
  buildCompareMaterialsGeoJson,
  buildPlumeAnchorFeatures,
  buildPlumeCloudFeature,
  buildPlumeDaySeries,
  buildPlumeDepositionFeature,
  buildPlumeStats,
  buildPlumeTrackFeatures,
  buildPlumeWaypoints,
  elapsedPlumeHour,
  stateLabel,
  roundHourMs,
  type PlumeAnchorMark,
  type PlumeLayerState,
  type PlumeSource,
  type PlumeWaypoint,
} from './lib/plume';
import { loadSavedPlumeEvent, savePlumeEvent } from './lib/plumeStorage';
import {
  PLUME_COMPARE_ORDER,
  PLUME_MATERIAL_COLORS,
  PLUME_MATERIAL_IDS,
  plumeMaterial,
  type PlumeMaterialId,
} from './lib/plumeMaterials';
import {
  buildPlumeCaseFile,
  importPlumeCaseFile,
  listPlumeArchives,
  loadPlumeArchive,
  PLUME_CASE_MAX_BYTES,
  plumeArchiveKey,
  plumeCaseFileName,
  updatePlumeArchiveObs,
  type PlumeArchiveMeta,
} from './lib/windCache';
import { insideConusGrid } from './lib/openMeteo';
import {
  DEFAULT_PLUME_PARAMS,
  depositionCells,
  simulateDispersion,
  type AsosBiasInput,
  type DispersionOptions,
  type DispersionResult,
  type PlumeModelParams,
} from './lib/dispersion';
import type { AirAlertSummary, PlumeArchiveUi, PlumeCompareRow, PlumeUiState } from './components/PlumePanel';
import { alertsToCells, CATEGORY_COLORS, classifyAlert, parseEventMotion, type StormCell } from './lib/nws';
import { parseUrlState, serializeUrlState, type RadarMode } from './lib/urlState';
import { MAX_TOTAL_SHIFT_KM, alertAnchorInputs, buildCorrectionPlan, type ObsAnchor } from './lib/correction';
import { bearingDeg, distanceM, type LatLon } from './lib/geo';
import { esc, fmtLatLon, fmtMotion, fmtNum, fmtOffset, fmtSpeed, fmtTime, fmtTimeInZone, fmtZeta, fmtZulu } from './lib/format';
import { compass16, fmtBearing, uvToWind, type SpeedUnit } from './lib/wind';
import { eyeProbe, eyeTelemetry, trackSeries } from './lib/eyeStats';
import type { ParticleOptions } from './engine/ParticleEngine';

const HOUR = 3_600_000;

/** GFS plume median height (m) at a fractional hour, for flying the ECMWF / GEM members at the same altitude. */
function medianAltitudeAt(result: DispersionResult): (hour: number) => number {
  const snaps = result.snapshots;
  return (hour: number) => {
    if (!snaps.length) return 10;
    const h = Math.max(0, Math.min(snaps.length - 1, hour));
    const i = Math.floor(h);
    const j = Math.min(snaps.length - 1, i + 1);
    const a = snaps[i].airborneKg > 0 ? snaps[i].medianAltM : snaps[Math.max(0, i - 1)].medianAltM;
    const b = snaps[j].airborneKg > 0 ? snaps[j].medianAltM : a;
    return Math.max(10, a + (b - a) * (h - i));
  };
}
const MODE_COLORS: Record<TrackMode, string> = { steering: '#00f0ff', bunkers: '#ef4444', surface: '#10b981' };

interface LockedEye extends LockedEyeView, LatLon {}

const initialUrl = parseUrlState(window.location.search);
const initialSearch = new URLSearchParams(window.location.search);
const savedPlume = loadSavedPlumeEvent();
const hasExplicitPlumeUrl =
  initialSearch.has('plume') || initialSearch.has('pt') || initialSearch.has('ps') || initialSearch.has('ph') || initialSearch.has('plumeHour');
const initialPlumeStart =
  initialUrl.plumeStart ?? (!hasExplicitPlumeUrl && savedPlume ? savedPlume.startMs : PLUME_RELEASE_MS);
/**
 * Start hour: an explicit `ph`, else the live elapsed hour, else - for an event
 * older than the 7-day window - the operator's last pinned hour or the final
 * hour (T+168), so an archived history never opens on an empty T+0.
 */
const initialPlumeHour =
  initialSearch.has('ph') || initialSearch.has('plumeHour')
    ? (initialUrl.plumeHour ?? 0)
    : (elapsedPlumeHour(initialPlumeStart) ??
      (Date.now() > initialPlumeStart + PLUME_MAX_H * HOUR
        ? (!hasExplicitPlumeUrl && savedPlume?.hour !== undefined ? savedPlume.hour : PLUME_MAX_H)
        : 0));
const resolvedInitialPlumeSource: PlumeSource = initialUrl.plumeSource
  ? {
      lat: initialUrl.plumeSource.lat,
      lon: initialUrl.plumeSource.lon,
      label:
        initialUrl.plumeSource.label ||
        `Custom ${fmtLatLon(initialUrl.plumeSource.lat, initialUrl.plumeSource.lon)}`,
    }
  : !hasExplicitPlumeUrl && savedPlume
    ? savedPlume.source
    : IAAAP_SOURCE;
// A pinned source outside the CONUS wind grid has no national winds, so its
// 7-day drift would be fabricated. Bookmarks, saved events and eye locks can
// all point outside coverage, so fall back to the known source and say so.
const initialPlumeSourceOutsideGrid = !insideConusGrid(resolvedInitialPlumeSource.lat, resolvedInitialPlumeSource.lon);
const isNarrow = () => window.matchMedia('(max-width: 900px)').matches;

function cellLabel(c: StormCell): string {
  const area = c.areaDesc.split(/;\s*/).slice(0, 2).join(', ');
  return area ? `${c.event} · ${area}` : c.event;
}

function vortexLabel(v: VortexCandidate): string {
  return v.isPressureMin ? `Synoptic Low ${fmtNum(v.pressure, 0)} hPa` : `Cyclonic Vortex ζ ${fmtZeta(v.zeta)}`;
}

export default function App() {
  const feeds = useFeeds();
  const { grid, frames, alerts, spc, status, patch, radarStamp, refreshAll } = feeds;
  const tl = useTimeline();

  const [level, setLevel] = useState<LevelKey>(initialUrl.level);
  const [mode, setMode] = useState<TrackMode>(initialUrl.mode);
  const [follow, setFollow] = useState(initialUrl.follow && !!initialUrl.eye);
  const [radar, setRadar] = useState<RadarMode>(initialUrl.radar);
  const [radarLoopIndex, setRadarLoopIndex] = useState<number | null>(null);
  const [radarOpacity, setRadarOpacity] = useState(0.72);
  const [unit, setUnit] = useState<SpeedUnit>('mph');
  const [particles, setParticles] = useState<ParticleOptions>(() => ({
    enabled: true,
    count: isNarrow() ? 2200 : 3800,
    speed: 1,
    trail: 0.88,
    wash: true,
  }));
  const [showAlerts, setShowAlerts] = useState(true);
  const [showSpc, setShowSpc] = useState(true);
  const [showTargets, setShowTargets] = useState(true);
  const [showStates, setShowStates] = useState(initialUrl.states);
  const [plumeOn, setPlumeOn] = useState(() => (hasExplicitPlumeUrl ? initialUrl.plume : (savedPlume?.enabled ?? initialUrl.plume)));
  const [plumeHour, setPlumeHour] = useState(initialPlumeHour);
  // Follow the live plume position until the operator pins an hour, so a tab
  // left open for hours never shows a stale plume.
  const [plumeAutoNow, setPlumeAutoNow] = useState(
    !(initialSearch.has('ph') || initialSearch.has('plumeHour')),
  );
  const [plumePlaying, setPlumePlaying] = useState(false);
  const [plumeStart, setPlumeStart] = useState(initialPlumeStart);
  const [plumeSource, setPlumeSource] = useState<PlumeSource>(() =>
    initialPlumeSourceOutsideGrid ? IAAAP_SOURCE : resolvedInitialPlumeSource,
  );
  const [followPlume, setFollowPlume] = useState(false);
  const [plumeRefreshKey, setPlumeRefreshKey] = useState(0);
  // Re-reads the plume cube from cache / archive (never a forced network fetch), e.g. after a case import.
  const [plumeReloadKey, setPlumeReloadKey] = useState(0);
  const [plumeArchives, setPlumeArchives] = useState<PlumeArchiveMeta[]>([]);
  const [plumeArchiveBusy, setPlumeArchiveBusy] = useState(false);
  // Ground PM2.5 meters layer: off by default so the map stays uncluttered.
  const [showAq, setShowAq] = useState(() => initialUrl.aq === true);
  const [aqRefreshKey, setAqRefreshKey] = useState(0);
  const [plumeParams, setPlumeParams] = useState<PlumeModelParams>(() => {
    const base = !hasExplicitPlumeUrl && savedPlume ? savedPlume.params : DEFAULT_PLUME_PARAMS;
    // A shared `pm=<id>` link picks the material filter on top of the saved settings.
    return initialUrl.plumeMaterial ? { ...base, material: initialUrl.plumeMaterial } : base;
  });
  const [plumeCompareAll, setPlumeCompareAll] = useState(
    () =>
      initialUrl.plumeCompareAll === true ||
      (!hasExplicitPlumeUrl && !initialSearch.has('pm') && savedPlume?.compareAll === true),
  );
  const [showPlumeCloud, setShowPlumeCloud] = useState(true);
  const [showPlumeDeposit, setShowPlumeDeposit] = useState(true);
  // Multi-model check: on-demand ECMWF + GEM centroid tracks beside the GFS plume
  // (off on initial load so cold page loads stay well under Open-Meteo's burst cap).
  const [showEnsemble, setShowEnsemble] = useState(false);
  // Observation anchoring: radar echo + alert centroids nudge the modelled
  // track. Remembered locally so the operator's choice survives reloads.
  const [plumeObs, setPlumeObs] = useState(() => savedPlume?.obs ?? true);
  const [identify, setIdentify] = useState(false);
  const [leftOpen, setLeftOpen] = useState(() => !isNarrow());
  const [rightOpen, setRightOpen] = useState(() => !isNarrow() || !!initialUrl.eye);
  const [cursor, setCursor] = useState<LatLon | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState<Record<string, boolean>>({});
  const [microKey, setMicroKey] = useState(0);
  const mapApi = useRef<MapApi | null>(null);

  const [eye, setEye] = useState<LockedEye | null>(() =>
    initialUrl.eye
      ? {
          ...initialUrl.eye,
          id: null,
          label: initialUrl.label || `Shared Eye ${fmtLatLon(initialUrl.eye.lat, initialUrl.eye.lon)}`,
          source: 'url',
          color: '#00f0ff',
          lockTime: Date.now(),
          nws: null,
        }
      : null,
  );

  // Slow 15 s clock in App so TopBar's local 1 s ticker does not re-render
  // MapView, LeftDeck and PlumePanel every second.
  const [clock, setClock] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setClock(Date.now()), 15_000);
    // Hidden tabs throttle timers; resync the moment the tab comes back so the
    // plume re-derives "now" from the real clock instead of the last tick.
    const onVis = () => !document.hidden && setClock(Date.now());
    document.addEventListener('visibilitychange', onVis);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, []);

  const flash = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast((t) => (t === msg ? null : t)), 2600);
  }, []);

  useEffect(() => {
    if (!initialPlumeSourceOutsideGrid) return;
    flash(
      `Plume source ${fmtLatLon(resolvedInitialPlumeSource.lat, resolvedInitialPlumeSource.lon)} is outside the GFS wind grid — reset to ${IAAAP_SOURCE.label}`,
    );
  }, [flash]);

  // ---------- data products ----------
  const micro = useMicroGrid(eye, patch, microKey);
  const sampler = useMemo(() => (grid ? new BlendedSampler(grid, micro) : null), [grid, micro]);
  const t = tl.t;

  const statesGeo = useStates();
  const plumeGrid = usePlumeGrid(plumeOn, plumeSource, patch, plumeRefreshKey, plumeStart, plumeReloadKey);
  const plumeSampler = useMemo(
    () => (plumeGrid ? new BlendedSampler(plumeGrid.grid, plumeGrid.micro) : null),
    [plumeGrid],
  );
  const plumeTimes = plumeGrid?.grid.times;
  const plumeWindEndMs = plumeTimes && plumeTimes.length ? plumeTimes[plumeTimes.length - 1] : undefined;
  const plumeInRange =
    !!plumeTimes && plumeTimes.length > 0 && plumeStart >= plumeTimes[0] && plumeStart <= plumeTimes[plumeTimes.length - 1];
  const plumeCoverageH =
    plumeTimes && plumeTimes.length > 0 ? Math.max(0, Math.round((plumeTimes[plumeTimes.length - 1] - plumeStart) / HOUR)) : null;
  const plumeTimeMs = plumeStart + plumeHour * HOUR;
  const usePlumeWindField = plumeOn && !!plumeSampler && plumeInRange;
  const frame = useMemo(() => {
    if (usePlumeWindField && plumeSampler) return buildFrameField(plumeSampler, plumeTimeMs, level);
    return sampler ? buildFrameField(sampler, t, level) : null;
  }, [usePlumeWindField, plumeSampler, plumeTimeMs, sampler, t, level]);
  // Slider drags update the panel immediately; the ~100 ms particle run follows at low priority.
  const plumeModelParams = useDeferredValue(plumeParams);
  const cells = useMemo(() => (alerts ? alertsToCells(alerts.features, 40) : []), [alerts]);
  // Two runs: the base model (what the wind alone says) and, when observations
  // are anchored, a second run that reconciles with them and re-integrates
  // forward. The base run is what radar echo sampling is measured against, so
  // the anchors never feed back into their own measurement.
  const plumeSimOpts = useMemo<DispersionOptions | null>(() => {
    if (!plumeOn || !plumeSampler || !plumeInRange) return null;
    const g = plumeSampler.national;
    return {
      source: plumeSource,
      startMs: plumeStart,
      maxHours: PLUME_MAX_H,
      // Starting inventory follows the material filter (Pb = the confirmed ~3,066 kg).
      leadMassKg: plumeMaterial(plumeModelParams.material).defaultMassKg,
      params: plumeModelParams,
      wind: (lv, la, lo, tt) => plumeSampler.uvMs(la, lo, tt, lv),
      mixingHeightAt: (la, lo, tt) => plumeSampler.blhM(la, lo, tt),
      precipMmHAt: (la, lo, tt) => plumeSampler.precipMmH(la, lo, tt),
      // Stability + synoptic vertical motion only when the cube carries them
      // (older cached / MET backup grids stay neutral class D, no w).
      shortwaveWm2At: g.shortwave ? (la, lo, tt) => plumeSampler.shortwaveWm2(la, lo, tt) : undefined,
      cloudCoverPctAt: g.cloudCover ? (la, lo, tt) => plumeSampler.cloudCoverPct(la, lo, tt) : undefined,
      w850MsAt: g.w850 ? (la, lo, tt) => plumeSampler.w850Ms(la, lo, tt) : undefined,
      // Snow scavenging only when the cube carries snowfall (older cubes: rain only).
      snowfallCmHAt: g.snowfall ? (la, lo, tt) => plumeSampler.snowfallCmH(la, lo, tt) : undefined,
      windEndMs: plumeWindEndMs,
      particlesPerBin: 240,
    };
  }, [plumeOn, plumeSampler, plumeSource, plumeStart, plumeInRange, plumeModelParams, plumeWindEndMs]);
  const dispersionModel = useMemo(() => (plumeSimOpts ? simulateDispersion(plumeSimOpts) : null), [plumeSimOpts]);
  const modelTrack = dispersionModel?.track ?? null;
  // Minute-quantised so a restart re-runs at most once a minute, not on every
  // 1 s clock tick.
  const planNowMs = Math.floor(tl.nowMs / 60_000) * 60_000;
  const echo = useRadarEcho(modelTrack, plumeStart, planNowMs, plumeOn && plumeObs && !!dispersionModel, frames);
  const obsPlan = useMemo(() => {
    if (!modelTrack?.length) return null;
    return buildCorrectionPlan({
      track: modelTrack,
      startMs: plumeStart,
      nowMs: planNowMs,
      radar: echo.readings.map((r) => ({
        timeMs: r.timeMs,
        shiftKm: r.sample.shiftKm,
        shiftBearing: r.sample.shiftBearing,
        hasEcho: r.sample.hasEcho,
      })),
      // Only air-quality / hazmat alerts describe a plume; storm warnings never do.
      alerts: alertAnchorInputs(cells),
    });
  }, [modelTrack, plumeStart, planNowMs, echo.readings, cells]);
  // An archived cube means the release is older than the live window, so live
  // radar / ASOS belong to a later week: replay what was frozen during the live
  // week instead (only when it was frozen for this source).
  const replayObs = useMemo(() => {
    const so = plumeGrid?.archived ? plumeGrid.savedObs : null;
    if (!so) return null;
    if (so.source && distanceM(so.source, plumeSource) > 50_000) return null;
    return so.anchors.length || so.asosBias ? so : null;
  }, [plumeGrid, plumeSource]);
  const activeAnchors = useMemo<ObsAnchor[]>(
    () => (replayObs ? replayObs.anchors : (obsPlan?.anchors ?? [])),
    [replayObs, obsPlan],
  );
  const obsAnchors = useMemo(() => (plumeObs ? activeAnchors : []), [plumeObs, activeAnchors]);

  // ---------- live airport winds (IEM ASOS) ----------
  // Networks along the base model's 0..NOW path, with the NOW position's own
  // states first. Coordinates are rounded to 1 deg and the list is joined into
  // a key so the fetch does not restart on every clock tick or re-run.
  const asosNowMs = Math.floor(clock / 600_000) * 600_000;
  const asosNetKey = useMemo(() => {
    if (!plumeOn || !modelTrack?.length || elapsedPlumeHour(plumeStart, asosNowMs) === null) return '';
    const r = (x: number) => Math.round(x);
    const nowPos = positionAt(modelTrack, asosNowMs);
    const path = modelTrack.filter((p, i) => p.t <= asosNowMs && i % 6 === 0).map((p) => ({ lat: r(p.lat), lon: r(p.lon) }));
    const head = nowPos ? asosNetworksNear([{ lat: r(nowPos.lat), lon: r(nowPos.lon) }], 450, 3) : [];
    const along = asosNetworksNear(path.length ? path : [plumeSource], 450, 5);
    return [...new Set([...head, ...along])].slice(0, 6).sort().join(',');
  }, [plumeOn, modelTrack, plumeStart, asosNowMs, plumeSource]);
  const asosNetworks = useMemo(() => (asosNetKey ? asosNetKey.split(',') : []), [asosNetKey]);
  const asosObs = useAsosWinds(plumeOn, asosNetworks, patch, plumeRefreshKey);
  /** Observed-minus-GFS 10 m wind around the base model's NOW position. */
  const asosSummary = useMemo(() => {
    if (!asosObs?.length || !plumeSampler || !modelTrack?.length) return null;
    if (elapsedPlumeHour(plumeStart, asosNowMs) === null) return null;
    const target = positionAt(modelTrack, asosNowMs);
    if (!target) return null;
    return computeAsosWindBias(asosObs, target, (la, lo, tt) => plumeSampler.uvMs(la, lo, tt, '10m'), 180);
  }, [asosObs, plumeSampler, modelTrack, plumeStart, asosNowMs]);
  // Rounded so tiny bias wobbles do not re-run the particle model.
  const asosBiasKey =
    asosSummary && asosSummary.stationCount >= MIN_ASOS_STATIONS
      ? `${asosSummary.biasU.toFixed(1)},${asosSummary.biasV.toFixed(1)},${asosSummary.stationCount},${asosNowMs}`
      : '';
  const asosBias = useMemo<AsosBiasInput | null>(() => {
    if (!asosBiasKey) return null;
    const [u, v, n, now] = asosBiasKey.split(',').map(Number);
    return { biasU: u, biasV: v, stationCount: n, nowMs: now };
  }, [asosBiasKey]);
  const replayBias = useMemo<AsosBiasInput | null>(() => replayObs?.asosBias ?? null, [replayObs]);
  const obsBias = plumeObs ? (replayObs ? replayBias : asosBias) : null;

  // Freeze what was observed during the live week into the release-day archive
  // (anchors accumulate; newest airport bias wins), debounced so a burst of
  // re-plans writes once. Never while replaying an archive.
  const freezeSig = useMemo(() => {
    if (!plumeOn || plumeGrid?.archived || !plumeInRange) return '';
    if (elapsedPlumeHour(plumeStart, planNowMs) === null) return '';
    const anchors = obsPlan?.anchors ?? [];
    if (!anchors.length && !asosBiasKey) return '';
    return `${plumeStart}|${anchors.map((a) => `${a.kind}:${a.timeMs}:${a.obs.lat.toFixed(3)},${a.obs.lon.toFixed(3)}`).join(';')}|${asosBiasKey}`;
  }, [plumeOn, plumeGrid, plumeInRange, plumeStart, planNowMs, obsPlan, asosBiasKey]);
  const freezeRef = useRef({ anchors: [] as ObsAnchor[], bias: null as AsosBiasInput | null, source: plumeSource, start: plumeStart });
  useEffect(() => {
    freezeRef.current = { anchors: obsPlan?.anchors ?? [], bias: asosBias, source: plumeSource, start: plumeStart };
  });
  useEffect(() => {
    if (!freezeSig) return;
    const id = window.setTimeout(() => {
      const f = freezeRef.current;
      void updatePlumeArchiveObs(plumeArchiveKey(f.start), {
        anchors: f.anchors,
        asosBias: f.bias,
        savedAt: Date.now(),
        label: f.source.label,
        source: { lat: f.source.lat, lon: f.source.lon },
      })
        .then((ok) => (ok ? listPlumeArchives().then(setPlumeArchives) : undefined))
        .catch(() => undefined);
    }, 15_000);
    return () => window.clearTimeout(id);
  }, [freezeSig]);

  const dispersion = useMemo(() => {
    if (!dispersionModel || !plumeSimOpts) return dispersionModel;
    if (!obsAnchors.length && !obsBias) return dispersionModel;
    return simulateDispersion({ ...plumeSimOpts, anchors: obsAnchors, maxShiftKm: MAX_TOTAL_SHIFT_KM, asosBias: obsBias });
  }, [dispersionModel, plumeSimOpts, obsAnchors, obsBias]);
  /** All 5 material runs sharing the exact same wind cube, anchors & bias (only computed when "All" is on). */
  const compareRuns = useMemo(() => {
    if (!plumeOn || !plumeCompareAll || !plumeSimOpts || !dispersion) return null;
    // The material `dispersion` was actually run with: the deferred model
    // params, not the live UI state, so a pending material switch can never
    // file the previous material's run under the new material's slot.
    const activeId = plumeMaterial(plumeSimOpts.params.material).id;
    const out = new Map<PlumeMaterialId, DispersionResult>();
    for (const id of PLUME_COMPARE_ORDER) {
      if (id === activeId) {
        out.set(id, dispersion);
      } else {
        out.set(
          id,
          simulateDispersion({
            ...plumeSimOpts,
            particlesPerBin: 120,
            leadMassKg: plumeMaterial(id).defaultMassKg,
            params: { ...plumeSimOpts.params, material: id },
            ...(obsAnchors.length || obsBias ? { anchors: obsAnchors, maxShiftKm: MAX_TOTAL_SHIFT_KM, asosBias: obsBias } : {}),
          }),
        );
      }
    }
    return out;
  }, [plumeOn, plumeCompareAll, plumeSimOpts, dispersion, obsAnchors, obsBias]);
  /** What the anchors actually did to the position at the current minute. */
  const obsApplied = useMemo(() => {
    if (!dispersionModel || !dispersion || dispersion === dispersionModel) return null;
    const base = positionAt(dispersionModel.track, planNowMs);
    const shown = positionAt(dispersion.track, planNowMs);
    if (!base || !shown) return null;
    const km = distanceM(base, shown) / 1000;
    return {
      km,
      bearing: km > 0.05 ? bearingDeg(base, shown) : 0,
      applied: dispersion.anchorsApplied.filter((a) => a.km > 0).length,
    };
  }, [dispersionModel, dispersion, planNowMs]);
  // The anchors as drawn: observed centroid, the model position it disagreed
  // with, and how much of that gap the run actually took.
  const plumeAnchors = useMemo<PlumeAnchorMark[]>(() => {
    const plan = activeAnchors;
    if (!plumeObs || !plan.length) return [];
    return plan.map((a, i) => ({
      kind: a.kind,
      hour: Math.round((a.timeMs - plumeStart) / HOUR),
      label: a.label,
      obs: a.obs,
      model: a.model,
      obsKm: a.obsKm,
      km: dispersion?.anchorsApplied[i]?.km ?? 0,
    }));
  }, [activeAnchors, plumeObs, plumeStart, dispersion]);
  const plumeAnchorGeo = useMemo(() => buildPlumeAnchorFeatures(plumeAnchors), [plumeAnchors]);
  const plumeTrack = dispersion?.track ?? null;
  const plumeSnap = useMemo(
    () => (dispersion && dispersion.snapshots.length ? dispersion.snapshots[Math.min(plumeHour, dispersion.snapshots.length - 1)] : null),
    [dispersion, plumeHour],
  );
  const plumePos = useMemo(
    () => (plumeTrack && plumeTrack.length ? positionAt(plumeTrack, plumeStart + plumeHour * HOUR) : null),
    [plumeTrack, plumeStart, plumeHour],
  );
  const plumeSpreadAt = useCallback(
    (h: number) => dispersion?.snapshots[Math.min(h, dispersion.snapshots.length - 1)]?.p90Km ?? 0,
    [dispersion],
  );
  const plumeWps = useMemo(
    () => (plumeTrack && plumeTrack.length ? buildPlumeWaypoints(plumeTrack, statesGeo, plumeSpreadAt, plumeSource) : []),
    [plumeTrack, statesGeo, plumeSpreadAt, plumeSource],
  );
  const plumeDays = useMemo(
    () => (plumeTrack && plumeTrack.length ? buildPlumeDaySeries(plumeTrack, statesGeo, plumeSpreadAt, plumeSource) : []),
    [plumeTrack, statesGeo, plumeSpreadAt, plumeSource],
  );
  const plumeState = useMemo(
    () => (plumePos ? stateLabel(plumePos.lat, plumePos.lon, statesGeo) : null),
    [plumePos, statesGeo],
  );
  const plumeTrackGeo = useMemo(
    () => (plumeTrack ? buildPlumeTrackFeatures(plumeTrack, tl.nowMs) : null),
    [plumeTrack, tl.nowMs],
  );

  // ---------- multi-model check (GFS · ECMWF · GEM) ----------
  const ensembleGrids = useEnsembleGrids(plumeOn && showEnsemble, plumeSource, patch, plumeRefreshKey);
  const ensembleMembers = useMemo<EnsembleMember[]>(() => {
    if (!dispersion?.track.length) return [];
    const members: EnsembleMember[] = [{ model: 'gfs', track: dispersion.track }];
    if (!ensembleGrids) return members;
    const altitudeAtHour = medianAltitudeAt(dispersion);
    for (const model of ['ecmwf', 'gem'] as const) {
      const g = ensembleGrids[model];
      const micro = model === 'ecmwf' ? (ensembleGrids.ecmwfMicro ?? null) : (ensembleGrids.gemMicro ?? null);
      // A member whose window starts after the release would hold its first
      // wind for the missing hours; skip it instead of inventing a track.
      if (!g || !g.times.length || g.times[0] > plumeStart + HOUR) continue;
      const s = new BlendedSampler(g, micro);
      members.push({
        model,
        track: computeEnsembleTrack({
          source: plumeSource,
          startMs: plumeStart,
          maxHours: PLUME_MAX_H,
          wind: (lv, la, lo, tt) => s.uvMs(la, lo, tt, lv),
          altitudeAtHour,
          windEndMs: g.times[g.times.length - 1],
        }),
      });
    }
    return members;
  }, [dispersion, ensembleGrids, plumeSource, plumeStart]);
  const ensembleSpread = useMemo(
    () => (ensembleMembers.length >= 2 ? summarizeEnsembleAt(ensembleMembers, plumeHour) : null),
    [ensembleMembers, plumeHour],
  );
  const ensembleGeo = useMemo(
    () => (showEnsemble && ensembleMembers.length >= 2 ? buildEnsembleGeoJson(ensembleMembers, tl.nowMs) : null),
    [showEnsemble, ensembleMembers, tl.nowMs],
  );
  // Clock-based so the readout, the badge and the auto-follow never disagree.
  const elapsedNowH = elapsedPlumeHour(plumeStart, clock);

  // ---------- ground PM2.5 meters ----------
  // Fetched only while the AQ layer or the plume is on: zero bytes otherwise.
  const aqStations = useAirQuality(showAq || plumeOn, patch, aqRefreshKey);
  const aqGeo = useMemo(() => (aqStations ? buildAqGeoJson(aqStations) : null), [aqStations]);
  // Minute-quantised live position, so the summary is not rebuilt every 1 s tick.
  const aqNowMs = Math.floor(clock / 60_000) * 60_000;
  const plumeNowPos = useMemo(
    () =>
      plumeTrack && plumeTrack.length && elapsedPlumeHour(plumeStart, aqNowMs) !== null
        ? positionAt(plumeTrack, aqNowMs)
        : null,
    [plumeTrack, plumeStart, aqNowMs],
  );
  const aqSummary = useMemo(
    () => (plumeOn && aqStations && aqStations.length && plumeNowPos ? summarizeDownwindAq(aqStations, plumeNowPos, 120) : null),
    [plumeOn, aqStations, plumeNowPos],
  );

  // Auto-follow: the displayed hour tracks the live position, so coming back to
  // a tab after hours shows the plume where it actually is, not where it was.
  // Driven by the 1 s clock, not the 30 s timeline tick, so a returning tab
  // re-syncs immediately instead of showing where the plume was.
  useEffect(() => {
    const live = elapsedPlumeHour(plumeStart, clock);
    if (!plumeAutoNow || !plumeOn || plumePlaying || live === null) return;
    if (live !== plumeHour) setPlumeHour(live);
  }, [plumeAutoNow, plumeOn, plumePlaying, plumeStart, clock, plumeHour]);
  const plumeCloudGeo = useMemo(() => (plumeSnap ? buildPlumeCloudFeature(plumeSnap) : null), [plumeSnap]);
  const plumeDeposition = useMemo(
    () => (dispersion ? depositionCells(dispersion, plumeHour) : null),
    [dispersion, plumeHour],
  );
  const plumeDepositionGeo = useMemo(
    () => (plumeDeposition ? buildPlumeDepositionFeature(plumeDeposition) : null),
    [plumeDeposition],
  );
  const plumeStats = useMemo(
    () => (dispersion && dispersion.snapshots.length && plumeDeposition ? buildPlumeStats(dispersion, plumeHour, plumeDeposition) : null),
    [dispersion, plumeHour, plumeDeposition],
  );
  const compareOverlay = useMemo(() => {
    if (!compareRuns) return { geo: null as GeoJSON.FeatureCollection | null, rows: [] as PlumeCompareRow[] };
    const tMs = plumeStart + plumeHour * HOUR;
    const inputs = PLUME_COMPARE_ORDER.map((id) => {
      const res = compareRuns.get(id)!;
      const spec = plumeMaterial(id);
      const snap = res.snapshots[Math.min(plumeHour, res.snapshots.length - 1)];
      const dep = depositionCells(res, plumeHour);
      return {
        material: id,
        short: spec.short,
        color: PLUME_MATERIAL_COLORS[id],
        cloud: snap ? buildPlumeCloudFeature(snap) : { type: 'FeatureCollection' as const, features: [] },
        deposition: buildPlumeDepositionFeature(dep),
        track: res.track,
        pos: res.track.length ? positionAt(res.track, tMs) : null,
        releasedKg: res.initialAirborneKg,
        stats: res.snapshots.length ? buildPlumeStats(res, plumeHour, dep) : null,
      };
    });
    const byId = new Map(inputs.map((x) => [x.material, x]));
    const rows: PlumeCompareRow[] = PLUME_MATERIAL_IDS.map((id) => {
      const item = byId.get(id)!;
      const spec = plumeMaterial(id);
      const st = item.stats;
      return {
        id,
        short: spec.short,
        color: PLUME_MATERIAL_COLORS[id],
        confirmed: spec.status === 'confirmed',
        airborneKg: st?.airborneKg ?? 0,
        airbornePct: st?.airbornePct ?? 0,
        depositedPct: st?.depositedPct ?? 0,
        maxDepositionGm2: st?.maxDepositionGm2 ?? 0,
      };
    });
    const geo = buildCompareMaterialsGeoJson(inputs, { showCloud: showPlumeCloud, showDeposit: showPlumeDeposit });
    return { geo, rows };
  }, [compareRuns, plumeStart, plumeHour, showPlumeCloud, showPlumeDeposit]);
  const plumeLayer = useMemo<PlumeLayerState | null>(() => {
    if (!plumeOn || !plumeTrackGeo || !plumeCloudGeo || !plumeDepositionGeo || !plumeStats) return null;
    return {
      track: plumeTrackGeo,
      cloud: plumeCloudGeo,
      deposition: plumeDepositionGeo,
      anchors: plumeAnchorGeo,
      pos: plumePos,
      state: plumeState,
      spreadKm: plumeStats.p90Km,
      source: plumeSource,
      waypoints: plumeWps,
      stats: plumeStats,
      showCloud: showPlumeCloud,
      showDeposit: showPlumeDeposit,
      ensemble: ensembleGeo,
      showEnsemble,
      compareMaterials: compareOverlay.geo,
    };
  }, [
    plumeOn,
    plumeTrackGeo,
    plumeCloudGeo,
    plumeDepositionGeo,
    plumeAnchorGeo,
    plumeStats,
    plumePos,
    plumeState,
    plumeSource,
    plumeWps,
    showPlumeCloud,
    showPlumeDeposit,
    ensembleGeo,
    showEnsemble,
    compareOverlay.geo,
  ]);
  // Local release-day archives (90-day store), refreshed when the plume cube changes.
  useEffect(() => {
    if (!plumeOn) return;
    let live = true;
    // Give the fire-and-forget archive write of a fresh cube a moment to land.
    const id = window.setTimeout(() => {
      void listPlumeArchives()
        .then((l) => live && setPlumeArchives(l))
        .catch(() => undefined);
    }, 1500);
    return () => {
      live = false;
      window.clearTimeout(id);
    };
  }, [plumeOn, plumeGrid]);
  const plumeBeyondCoverage = plumeCoverageH !== null && plumeHour > plumeCoverageH;
  const plumeExtrapolated = !!plumeTrack?.some((p) => p.extrapolated) || plumeBeyondCoverage;

  const alertsGeo = useMemo<GeoJSON.FeatureCollection | null>(() => {
    if (!alerts) return null;
    const feats = alerts.features
      .filter((f) => f.geometry)
      .map((f) => {
        const pr = f.properties ?? {};
        const cls = classifyAlert(pr.event);
        const m = parseEventMotion(pr.parameters?.eventMotionDescription as string[] | undefined);
        return {
          type: 'Feature' as const,
          geometry: f.geometry as unknown as GeoJSON.Geometry,
          properties: {
            event: pr.event ?? 'Alert',
            headline: pr.headline ?? '',
            areaDesc: pr.areaDesc ?? '',
            severity: pr.severity ?? '',
            expires: pr.ends ?? pr.expires ?? '',
            sender: pr.senderName ?? '',
            color: cls.color,
            prio: cls.priority,
            motion: m ? `From ${fmtBearing(m.fromDeg)}° @ ${m.speedKt} kt → moving ${compass16(m.towardDeg)}` : '',
          },
        };
      })
      .sort((a, b) => a.properties.prio - b.properties.prio);
    return { type: 'FeatureCollection', features: feats };
  }, [alerts]);

  // Vortex scan on the national grid at the timeline hour.
  const scanHour = Math.round(t / HOUR) * HOUR;
  const vortices = useMemo(
    () => (grid ? scanGridVortices(grid, scanHour, timeSlice, '850', { minZeta: 1e-5, maxCount: 6 }) : []),
    [grid, scanHour],
  );

  const airAlerts = useMemo<AirAlertSummary[]>(
    () =>
      cells
        .filter((c) => c.category === 'air')
        .map((c) => ({
          id: c.id,
          event: c.event,
          areaDesc: c.areaDesc.split(/;\s*/).slice(0, 3).join(', ') || c.sender,
          lat: c.lat,
          lon: c.lon,
          onsetMs: c.onsetMs,
          inIowa: !!c.inIowa,
        })),
    [cells],
  );

  const detected = useMemo<DetectedItem[]>(() => {
    const items: DetectedItem[] = cells.slice(0, 25).map((c) => ({
      id: `cell:${c.id}`,
      kind: 'cell',
      isAirHazard: c.category === 'air',
      title: c.event,
      sub: c.areaDesc.split(/;\s*/).slice(0, 3).join(', ') || c.sender,
      badge: `${c.severity.toUpperCase()}${c.radarFix ? ' · RADAR FIX' : c.inIowa ? ' · IOWA' : ''}`,
      color: c.color,
      lat: c.lat,
      lon: c.lon,
      motion: c.motion ? fmtMotion(c.motion.towardDeg, c.motion.speedKt * 0.514444, unit) : undefined,
    }));
    vortices.forEach((v, i) => {
      items.push({
        id: `vortex:${i}`,
        kind: 'vortex',
        title: vortexLabel(v),
        sub: `ζ850 ${fmtZeta(v.zeta)}e-5/s · depth ${fmtNum(v.depth, 1)} hPa${v.cape > 250 ? ` · CAPE ${Math.round(v.cape)}` : ''}`,
        badge: `SCORE ${v.score.toFixed(1)}`,
        color: v.isPressureMin ? '#f59e0b' : '#fbbf24',
        lat: v.lat,
        lon: v.lon,
      });
    });
    return items;
  }, [cells, vortices, unit]);

  const targets = useMemo<TargetFeature[]>(
    () =>
      detected.map((d) => ({ id: d.id, kind: d.kind, lat: d.lat, lon: d.lon, color: d.color, label: d.title, priority: 0 })),
    [detected],
  );

  // ---------- trajectory ----------
  const timelineStart = tl.nowMs - 2 * HOUR;
  const track = useMemo<TrackPoint[] | null>(() => {
    if (!eye || !sampler) return null;
    const back = Math.max(0, Math.min(26, Math.ceil((eye.lockTime - timelineStart) / HOUR)));
    return computeTrack({
      start: { lat: eye.lat, lon: eye.lon },
      t0: eye.lockTime,
      mode,
      wind: (lv, la, lo, tt) => sampler.uvMs(la, lo, tt, lv),
      hoursForward: 24,
      hoursBack: back,
      stepMin: 10,
      nwsMotion: eye.nws ? { u: eye.nws.u, v: eye.nws.v } : null,
    });
    // timelineStart only matters coarsely; recompute when the hour rolls over.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eye, sampler, mode, Math.floor(timelineStart / HOUR)]);

  const cone = useMemo(() => (track ? buildCone(track, mode) : null), [track, mode]);
  const wps = useMemo(() => (track ? pickWaypoints(track) : []), [track]);
  const series = useMemo(() => (track && sampler ? trackSeries(sampler, track) : []), [track, sampler]);

  const pos = useMemo<TrackPoint | null>(() => {
    if (!eye) return null;
    if (track) return positionAt(track, t);
    return { lat: eye.lat, lon: eye.lon, t, leadH: 0, u: 0, v: 0, speedMs: 0, headingDeg: 0, extrapolated: false };
  }, [eye, track, t]);

  const telemetry = useMemo(() => (pos && sampler ? eyeTelemetry(sampler, pos.lat, pos.lon, t) : null), [pos, sampler, t]);

  const modeColor = MODE_COLORS[mode];
  const eyeMarker = useMemo<EyeMarkerState | null>(
    () =>
      eye && pos
        ? { lat: pos.lat, lon: pos.lon, heading: pos.headingDeg, speedMs: pos.speedMs, label: eye.label, color: eye.color }
        : null,
    [eye, pos],
  );
  // ---------- radar selection ----------
  const pastView = t < tl.nowMs - 5 * 60_000;
  const futureView = t >= tl.nowMs + 60 * 60_000;
  const nexradVisible = (radar === 'hd' || radar === 'auto') && !pastView && !futureView;

  const timelineRadarIndex = useMemo(() => {
    if (!frames.length) return null;
    let idx = 0;
    frames.forEach((f, i) => {
      if (f.time <= t + 5 * 60_000) idx = i;
    });
    return idx;
  }, [frames, t]);

  const rvActiveIndex = useMemo(() => {
    if (!frames.length || radar === 'off' || futureView) return null;
    if (radar === 'loop') {
      // At live, the loop runs on its own clock. Scrubbing or playing the
      // timeline hands control back to the timeline frame.
      if (pastView || tl.playing) return timelineRadarIndex;
      return radarLoopIndex ?? frames.length - 1;
    }
    if (radar === 'auto' && pastView) return timelineRadarIndex;
    return null;
  }, [frames, radar, futureView, pastView, tl.playing, timelineRadarIndex, radarLoopIndex]);

  // Independent RainViewer animation while the timeline sits at live.
  useEffect(() => {
    if (radar !== 'loop' || !frames.length || tl.playing || pastView || futureView) {
      setRadarLoopIndex(null);
      return;
    }
    setRadarLoopIndex(0);
    const id = window.setInterval(() => {
      setRadarLoopIndex((v) => (v === null ? 0 : (v + 1) % frames.length));
    }, 500);
    return () => window.clearInterval(id);
  }, [radar, frames, tl.playing, pastView, futureView]);

  const forecastVisible = radar !== 'off' && futureView && !!sampler;
  const forecastGeo = useMemo(
    () => (forecastVisible && sampler ? buildForecastCells(sampler, t) : null),
    [forecastVisible, sampler, t],
  );

  const radarLabel =
    radar === 'off'
      ? 'OFF'
      : forecastVisible
        ? `GFS FORECAST ${fmtOffset((t - tl.nowMs) / 60_000)}`
        : rvActiveIndex !== null
          ? `LOOP ${fmtZulu(frames[rvActiveIndex].time)}`
          : nexradVisible
            ? pastView
              ? 'HD LIVE (latest)'
              : 'HD NEXRAD LIVE'
            : '—';
  const radarTicks = useMemo(() => frames.map((f) => (f.time - tl.nowMs) / 60_000).filter((m) => m >= -120 && m <= 0), [frames, tl.nowMs]);

  // ---------- actions ----------
  const lock = useCallback(
    (next: Omit<LockedEye, 'lockTime'> & { lockTime?: number }) => {
      setEye({ ...next, lockTime: next.lockTime ?? tl.t });
      setIdentify(false);
      setRightOpen(true);
    },
    [tl.t],
  );

  const lockCell = useCallback(
    (c: StormCell) => {
      const fixT = c.motion?.timeMs;
      const lockTime = fixT && fixT > tl.nowMs - 2 * HOUR && fixT <= tl.nowMs + 10 * 60_000 ? fixT : tl.nowMs;
      lock({
        id: `cell:${c.id}`,
        lat: c.lat,
        lon: c.lon,
        label: cellLabel(c),
        source: 'nws',
        color: CATEGORY_COLORS[c.category],
        nws: c.motion,
        lockTime,
      });
      if (c.category === 'tornado' || c.category === 'severe') setMode('bunkers');
      else if (c.category === 'hurricane' || c.category === 'tropical') setMode('steering');
      else if (c.category === 'air') setMode('surface');
    },
    [lock, tl.nowMs],
  );

  const trackPlumeFromAirAlert = useCallback(
    (a: AirAlertSummary) => {
      const label = `${a.event} · ${a.areaDesc.split(',')[0] || 'Alert'}`.slice(0, 80);
      if (!insideConusGrid(a.lat, a.lon)) {
        flash(`${a.event} sits outside the GFS wind grid — plume source unchanged`);
        return;
      }
      setPlumeSource({ lat: a.lat, lon: a.lon, label });
      const now = Date.now();
      const start =
        a.onsetMs && a.onsetMs >= now - 60 * HOUR && a.onsetMs <= now + 48 * HOUR
          ? roundHourMs(a.onsetMs)
          : roundHourMs(now);
      setPlumeStart(start);
      setPlumeAutoNow(false);
      setPlumeHour(0);
      setPlumeOn(true);
      setPlumePlaying(false);
      setLeftOpen(true);
      mapApi.current?.flyTo(a.lat, a.lon, 5.5);
      flash(`7-day plume source set to ${label}`);
    },
    [flash],
  );

  const plumeTarget = useCallback(
    (id: string) => {
      if (!id.startsWith('cell:')) return;
      const cellId = id.slice(5);
      const a = airAlerts.find((x) => x.id === cellId);
      if (a) trackPlumeFromAirAlert(a);
    },
    [airAlerts, trackPlumeFromAirAlert],
  );

  const lockTarget = useCallback(
    (id: string) => {
      if (id.startsWith('cell:')) {
        const c = cells.find((x) => `cell:${x.id}` === id);
        if (c) lockCell(c);
      } else if (id.startsWith('vortex:')) {
        const v = vortices[Number(id.slice(7))];
        if (v) lock({ id, lat: v.lat, lon: v.lon, label: vortexLabel(v), source: 'vortex', color: '#f59e0b', nws: null, lockTime: scanHour });
      }
    },
    [cells, vortices, lockCell, lock, scanHour],
  );

  const onPick = useCallback(
    (p: LatLon) => lock({ id: null, ...p, label: `Pinned Eye ${fmtLatLon(p.lat, p.lon)}`, source: 'manual', color: '#00f0ff', nws: null }),
    [lock],
  );

  const onSnap = useCallback(() => {
    if (!eye || !pos || !sampler) return;
    const here = { lat: pos.lat, lon: pos.lon };
    const fix = snapToEye(eyeProbe(sampler, t), here, cells, 2.5);
    if (fix.method === 'none') {
      flash('No organized vortex within 2.5° — eye unchanged');
      return;
    }
    const moved = distanceM(here, fix) / 1000;
    const dir = compass16(bearingDeg(here, fix));
    if (fix.method === 'nws-cell' && fix.cellIndex !== undefined) {
      lockCell(cells[fix.cellIndex]);
      flash(`Snapped to NWS cell ${moved.toFixed(0)} km ${dir}`);
      return;
    }
    setEye({
      ...eye,
      id: null,
      lat: fix.lat,
      lon: fix.lon,
      lockTime: t,
      nws: null,
      source: eye.source === 'nws' ? 'manual' : eye.source,
      label:
        fix.method === 'vorticity'
          ? `Vortex Eye · ζ ${fmtZeta(fix.zeta)} · ${fmtNum(fix.pressure, 0)} hPa`
          : `Low-Pressure Eye · ${fmtNum(fix.pressure, 1)} hPa`,
    });
    flash(`Snapped ${moved.toFixed(0)} km ${dir} to ${fix.method === 'vorticity' ? 'vorticity peak' : 'pressure minimum'}`);
  }, [eye, pos, sampler, t, cells, lockCell, flash]);

  const unlock = useCallback(() => {
    setEye(null);
    setFollow(false);
  }, []);

  const onRadarMode = useCallback(
    (next: RadarMode) => {
      // If the loop button is already active but the timeline was scrubbed,
      // clicking it should return to the live 2-hour loop, not switch radar off.
      if (next === 'off' && radar === 'loop' && !tl.isLive) {
        tl.goLive();
        flash('Radar loop ON');
        return;
      }
      setRadar(next);
      if (next === 'loop') {
        tl.setPlaying(false);
        if (!tl.isLive) tl.goLive();
        flash('Radar loop ON');
      } else if (next === 'off') {
        flash('Radar OFF');
      }
    },
    [radar, tl.isLive, tl.goLive, tl.setPlaying, flash],
  );
  const copyLink = useCallback(async () => {
    const url = window.location.href;
    try {
      await navigator.clipboard.writeText(url);
      flash('Live tracker link copied');
    } catch {
      window.prompt('Copy this live tracker link:', url);
    }
  }, [flash]);

  const refresh = useCallback(() => {
    refreshAll();
    setMicroKey((k) => k + 1);
    setPlumeRefreshKey((k) => k + 1);
    setAqRefreshKey((k) => k + 1);
  }, [refreshAll]);

  const activeMat = plumeMaterial(plumeStats?.material ?? plumeParams.material);
  const activeMatColor = PLUME_MATERIAL_COLORS[activeMat.id];
  const plumeWaypointHtml = useCallback(
    (w: PlumeWaypoint) => `<div class="pop-title" style="--c:${activeMatColor}">${esc(activeMat.short.toUpperCase())} PLUME +${w.leadH}H</div>
      <div class="pop-grid">
        <span>Position</span><b>${esc(fmtLatLon(w.lat, w.lon))}</b>
        <span>ETA</span><b>${esc(fmtTimeInZone(w.t, IAAAP_TIME_ZONE, true))}</b>
        <span>Drift</span><b>${esc(fmtBearing(w.bearing))}° ${esc(compass16(w.bearing))}</b>
        <span>State</span><b>${esc(w.state ?? '—')}</b>
        <span>P90 spread</span><b>${esc(fmtNum(w.spreadKm, 0, ' km'))}</b>
      </div>`,
    [activeMatColor, activeMat.short],
  );

  const isDefaultPlumeSource =
    Math.abs(plumeSource.lat - IAAAP_SOURCE.lat) < 1e-4 &&
    Math.abs(plumeSource.lon - IAAAP_SOURCE.lon) < 1e-4 &&
    plumeSource.label === IAAAP_SOURCE.label;

  const activatePlumeCase = (releaseMs: number, source: LatLon & { label?: string } | null, note: string) => {
    if (source && !insideConusGrid(source.lat, source.lon)) {
      flash('Case source is outside the GFS wind grid — source unchanged');
    } else if (source) {
      const same = distanceM(source, plumeSource) < 1000;
      if (!same) {
        setPlumeSource({
          lat: source.lat,
          lon: source.lon,
          label: (source.label || `Case ${fmtLatLon(source.lat, source.lon)}`).slice(0, 80),
        });
      }
    }
    setPlumeStart(releaseMs);
    setPlumeAutoNow(false);
    setPlumePlaying(false);
    setPlumeHour(elapsedPlumeHour(releaseMs, Date.now()) ?? (Date.now() > releaseMs ? PLUME_MAX_H : 0));
    setPlumeOn(true);
    setPlumeReloadKey((k) => k + 1);
    flash(note);
  };

  const plumeArchiveUi: PlumeArchiveUi = {
    key: plumeArchiveKey(plumeStart),
    list: plumeArchives,
    busy: plumeArchiveBusy,
    pastWindow: elapsedNowH === null && clock > plumeStart,
    replayingObs: replayObs ? replayObs.anchors.length + (replayObs.asosBias ? 1 : 0) : 0,
    onExport: () => {
      setPlumeArchiveBusy(true);
      void loadPlumeArchive(plumeArchiveKey(plumeStart))
        .then((a) => {
          if (!a) {
            flash('No archived wind for this release date yet — it is saved while the release is inside the live 7-day window');
            return;
          }
          const file = buildPlumeCaseFile(a, plumeStart, plumeSource);
          const blob = new Blob([JSON.stringify(file)], { type: 'application/json' });
          const url = URL.createObjectURL(blob);
          const link = document.createElement('a');
          link.href = url;
          link.download = plumeCaseFileName(plumeStart);
          document.body.appendChild(link);
          link.click();
          link.remove();
          window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
          flash(`Exported ${link.download}`);
        })
        .catch((e: Error) => flash(`Export failed: ${e.message}`))
        .finally(() => setPlumeArchiveBusy(false));
    },
    onImport: (file) => {
      if (file.size > PLUME_CASE_MAX_BYTES) {
        flash('Case file is too large (64 MB max)');
        return;
      }
      setPlumeArchiveBusy(true);
      void file
        .text()
        .then((text) => {
          let json: unknown;
          try {
            json = JSON.parse(text);
          } catch {
            return null;
          }
          return importPlumeCaseFile(json);
        })
        .then((c) => {
          if (!c) {
            flash('Not a valid StormEye case file');
            return;
          }
          void listPlumeArchives().then(setPlumeArchives).catch(() => undefined);
          activatePlumeCase(c.releaseMs, c.source, `Imported case ${new Date(c.releaseMs).toISOString().slice(0, 10)} into the 90-day archive`);
        })
        .catch((e: Error) => flash(`Import failed: ${e.message}`))
        .finally(() => setPlumeArchiveBusy(false));
    },
    onOpen: (m) => {
      const releaseMs = m.releaseMs ?? Date.parse(`${m.date}T15:00:00Z`);
      if (!Number.isFinite(releaseMs)) return;
      activatePlumeCase(releaseMs, m.source, `Opened archived case ${m.date}`);
    },
  };

  const plumeUi: PlumeUiState = {
    enabled: plumeOn,
    autoNow: plumeAutoNow,
    hour: plumeHour,
    playing: plumePlaying,
    coverageH: plumeCoverageH,
    extrapolated: plumeExtrapolated,
    offGrid: !!dispersion?.offGrid,
    depletedHour: dispersion?.depletedHour ?? null,
    archivedWind: !!plumeGrid?.archived,
    archive: plumeArchiveUi,
    startMs: plumeStart,
    source: plumeSource,
    isDefaultSource: isDefaultPlumeSource,
    canUseLockedEye: !!eye,
    onUseLockedEye: () => {
      if (!eye) return;
      if (!insideConusGrid(eye.lat, eye.lon)) {
        flash('Locked eye is outside the GFS wind grid — plume source unchanged');
        return;
      }
      setPlumeSource({ lat: eye.lat, lon: eye.lon, label: eye.label.slice(0, 80) });
      setPlumeAutoNow(false);
      setPlumeHour(0);
      setPlumePlaying(false);
      setPlumeOn(true);
      mapApi.current?.flyTo(eye.lat, eye.lon, 5.5);
      flash(`7-day plume source moved to ${eye.label}`);
    },
    onResetSource: () => {
      setPlumeSource(IAAAP_SOURCE);
      setPlumeAutoNow(false);
      setPlumeHour(0);
      setPlumePlaying(false);
      mapApi.current?.flyTo(IAAAP_SOURCE.lat, IAAAP_SOURCE.lon, 5.5);
      flash(`Plume source reset to ${IAAAP_SOURCE.label}`);
    },
    nowMs: tl.nowMs,
    elapsedNowH,
    onJumpNow: () => {
      const h = elapsedPlumeHour(plumeStart, Date.now());
      if (h !== null) {
        setPlumeAutoNow(true);
        setPlumePlaying(false);
        setPlumeHour(h);
      }
    },
    airAlerts,
    nwsReady: !!alerts,
    onTrackAirAlert: trackPlumeFromAirAlert,
    unit,
    pos: plumePos,
    state: plumeState,
    distanceKm: plumePos ? distanceM(plumeSource, plumePos) / 1000 : null,
    bearing: plumePos ? bearingDeg(plumeSource, plumePos) : null,
    spreadKm: plumeStats ? plumeStats.p90Km : null,
    stats: plumeStats,
    params: plumeParams,
    onParams: (patch) => setPlumeParams((prev) => ({ ...prev, ...patch })),
    compareAll: plumeCompareAll,
    onCompareAll: (v) => {
      setPlumeCompareAll(v);
      if (v) setPlumeParams((prev) => ({ ...prev, material: 'pb' }));
    },
    compareRows: compareOverlay.rows,
    showCloud: showPlumeCloud,
    onShowCloud: setShowPlumeCloud,
    showDeposit: showPlumeDeposit,
    onShowDeposit: setShowPlumeDeposit,
    obs: {
      enabled: plumeObs,
      onToggle: setPlumeObs,
      readings: echo.readings.map((r) => ({
        hour: r.hour,
        source: r.source,
        hasEcho: r.sample.hasEcho,
        fraction: r.sample.fraction,
        shiftKm: r.sample.shiftKm,
        shiftBearing: r.sample.shiftBearing,
      })),
      loading: echo.loading,
      ready: !!dispersionModel,
      error: echo.error,
      anchors: activeAnchors.length,
      applied: obsApplied?.applied ?? 0,
      nowKm: obsApplied?.km ?? 0,
      nowBearing: obsApplied?.bearing ?? 0,
      notes: replayObs
        ? [
            `Replaying ${replayObs.anchors.length} observation anchor${replayObs.anchors.length === 1 ? '' : 's'}${replayObs.asosBias ? ' + the airport wind bias' : ''} frozen into the archive during the live week (saved ${fmtTimeInZone(replayObs.savedAt, IAAAP_TIME_ZONE, true)}).`,
          ]
        : (obsPlan?.notes ?? []),
    },
    asos: {
      state: status.asos.state,
      error: status.asos.error,
      enabled: plumeObs,
      networks: asosNetworks,
      loaded: asosObs?.length ?? 0,
      summary: asosSummary,
      applied: !!obsBias,
    },
    ensemble: {
      show: showEnsemble,
      onShow: setShowEnsemble,
      state: status.ensemble.state,
      error: status.ensemble.error,
      models: ensembleMembers.map((m) => m.model),
      spread: ensembleSpread,
    },
    aq: {
      showAq,
      onShowAq: setShowAq,
      state: status.aq.state,
      error: status.aq.error,
      stationCount: aqStations?.length ?? 0,
      summary: aqSummary,
    },
    mapLevel: level,
    onMapLevel: (lv) => {
      setLevel(lv);
      flash(`Map wind layer: ${LEVEL_INFO[lv].label}`);
    },
    daySeries: plumeDays,
    gridState: status.plume.state,
    gridDetail: status.plume.state === 'error' ? (status.plume.error ?? status.plume.detail) : status.plume.detail,
    inRange: plumeInRange,
    onToggle: (v) => {
      setPlumeOn(v);
      if (!v) setPlumePlaying(false);
    },
    follow: followPlume,
    onFollow: (v) => {
      setFollowPlume(v);
      if (v) setFollow(false);
    },
    onHour: (h) => {
      setPlumeAutoNow(false);
      setPlumePlaying(false);
      setPlumeHour(Math.max(0, Math.min(PLUME_MAX_H, Math.round(h))));
    },
    onPlay: () => {
      if (!plumeOn) setPlumeOn(true);
      if (plumeHour >= PLUME_MAX_H) setPlumeHour(0);
      setPlumeAutoNow(false);
      setPlumePlaying((v) => !v);
    },
    onStart: (ms) => {
      setPlumeStart(ms);
      setPlumeHour(0);
      setPlumeAutoNow(false);
      setPlumePlaying(false);
    },
    onReset: () => {
      setPlumeAutoNow(false);
      setPlumeStart(PLUME_RELEASE_MS);
      setPlumeHour(0);
      setPlumePlaying(false);
    },
    onCenter: () => {
      if (plumePos) mapApi.current?.flyTo(plumePos.lat, plumePos.lon, 5.5);
    },
  };

  const togglePlumeTop = useCallback(() => {
    if (plumeOn) {
      setPlumeOn(false);
      setPlumePlaying(false);
      flash('Plume drift OFF');
      return;
    }
    setPlumeOn(true);
    setPlumeAutoNow(false);
    setPlumeHour(0);
    setPlumePlaying(true);
    setLeftOpen(true);
    mapApi.current?.flyTo(plumeSource.lat, plumeSource.lon, 5);
    flash('7-day plume animation ON');
  }, [plumeOn, plumeSource, flash]);

  useEffect(() => {
    if (!plumeOn || !plumePlaying) return;
    const id = window.setInterval(() => setPlumeHour((h) => Math.min(PLUME_MAX_H, h + 1)), 160);
    return () => window.clearInterval(id);
  }, [plumeOn, plumePlaying]);

  useEffect(() => {
    if (plumePlaying && plumeHour >= PLUME_MAX_H) setPlumePlaying(false);
  }, [plumePlaying, plumeHour]);

  // Persist the spotted plume source, release time and settings locally so
  // closing and reopening the tracker resumes seamlessly across days.
  useEffect(() => {
    savePlumeEvent({
      enabled: plumeOn,
      source: plumeSource,
      startMs: plumeStart,
      params: plumeParams,
      ...(plumeCompareAll ? { compareAll: true } : {}),
      obs: plumeObs,
      ...(plumeAutoNow ? {} : { hour: plumeHour }),
      savedAt: Date.now(),
    });
  }, [plumeOn, plumeSource, plumeStart, plumeParams, plumeCompareAll, plumeObs, plumeAutoNow, plumeHour]);

  // ---------- URL sync ----------
  useEffect(() => {
    const q = serializeUrlState({
      eye: eye ? { lat: eye.lat, lon: eye.lon } : null,
      label: eye?.label ?? '',
      mode,
      level,
      follow,
      radar,
      states: showStates,
      plume: plumeOn,
      aq: showAq,
      plumeHour: plumeAutoNow ? undefined : plumeHour,
      plumeStart: plumeStart !== PLUME_RELEASE_MS ? plumeStart : undefined,
      plumeSource: !isDefaultPlumeSource ? plumeSource : undefined,
      plumeMaterial: plumeParams.material,
      plumeCompareAll,
    });
    const url = `${window.location.pathname}?${q}${window.location.hash}`;
    if (url !== `${window.location.pathname}${window.location.search}${window.location.hash}`) {
      window.history.replaceState(null, '', url);
    }
  }, [eye, mode, level, follow, radar, showStates, plumeOn, showAq, plumeHour, plumeAutoNow, plumeStart, plumeSource, isDefaultPlumeSource, plumeParams.material, plumeCompareAll]);

  // ---------- keyboard shortcuts ----------
  const { setPlaying, goLive } = tl;
  const hasEye = !!eye;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'i' || e.key === 'I') setIdentify((v) => !v);
      else if (e.key === 'Escape') setIdentify(false);
      else if (e.key === ' ') {
        e.preventDefault();
        setPlaying((v) => !v);
      } else if ((e.key === 'f' || e.key === 'F') && hasEye) setFollow((v) => !v);
      else if (e.key === 'l' || e.key === 'L') goLive();
      else if (e.key >= '1' && e.key <= '5') setLevel((['10m', '80m', '850', '500', '250'] as const)[Number(e.key) - 1]);
      else if (e.key === 'b' || e.key === 'B') {
        const next = !showStates;
        setShowStates(next);
        flash(`US state boundaries ${next ? 'ON' : 'OFF'}`);
      }
      else if (e.key === 'p' || e.key === 'P') {
        const next = !plumeOn;
        setPlumeOn(next);
        if (!next) setPlumePlaying(false);
        flash(`IAAAP plume drift ${next ? 'ON' : 'OFF'}`);
      }
      else if (e.key === 'a' || e.key === 'A') {
        const next = !showAq;
        setShowAq(next);
        flash(`AQ meters (PM2.5) ${next ? 'ON' : 'OFF'}`);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [setPlaying, goLive, hasEye, showStates, plumeOn, showAq, flash]);

  // ---------- popups ----------
  const waypointHtml = useCallback(
    (w: TrackPoint) => {
      const s = sampler?.sample(w.lat, w.lon, w.t, '10m');
      return `<div class="pop-title" style="--c:${modeColor}">+${w.leadH}H WAYPOINT</div>
        <div class="pop-grid">
          <span>Position</span><b>${esc(fmtLatLon(w.lat, w.lon))}</b>
          <span>ETA</span><b>${esc(fmtTime(w.t, true))}</b>
          <span>Motion</span><b>${esc(fmtMotion(w.headingDeg, w.speedMs, unit))}</b>
          <span>10m wind</span><b>${s ? esc(fmtSpeed(s.speed, unit)) : '—'}</b>
          <span>Gust</span><b>${s ? esc(fmtSpeed(s.gust, unit)) : '—'}</b>
          <span>Pressure</span><b>${s ? esc(fmtNum(s.pressure, 1, ' hPa')) : '—'}</b>
        </div>`;
    },
    [sampler, modeColor, unit],
  );

  const alertHtml = useCallback((pr: Record<string, unknown>) => {
    const exp = pr.expires ? fmtTime(Date.parse(String(pr.expires)), true) : '—';
    const rawColor = typeof pr.color === 'string' ? pr.color : '';
    const safeColor = /^#[0-9a-f]{3,8}$/i.test(rawColor) ? rawColor : '#f59e0b';
    return `<div class="pop-title" style="--c:${safeColor}">${esc(pr.event)}</div>
      <div class="pop-body">${esc(pr.headline)}</div>
      ${pr.motion ? `<div class="pop-motion">▶ ${esc(pr.motion)}</div>` : ''}
      <div class="pop-grid">
        <span>Severity</span><b>${esc(pr.severity)}</b>
        <span>Expires</span><b>${esc(exp)}</b>
        <span>Issued by</span><b>${esc(pr.sender)}</b>
      </div>
      <div class="pop-area">${esc(String(pr.areaDesc ?? '').slice(0, 220))}</div>
      <div class="pop-hint">Shift+Click to lock an eye here</div>`;
  }, []);

  // ---------- cursor readout ----------
  const readout = useMemo(() => {
    if (!cursor) {
      if (usePlumeWindField) {
        return (
          <span className="text-ink-2">
            <span className="text-[#f472b6]">PLUME T+{plumeHour}h</span> ({fmtTimeInZone(plumeTimeMs, IAAAP_TIME_ZONE, true)}) · Move over map for forecasted wind · Shift+Click to lock an eye
          </span>
        );
      }
      return <span className="text-ink-3">Move over the map for live wind telemetry · Shift+Click to lock a storm eye</span>;
    }
    const activeSampler = usePlumeWindField && plumeSampler ? plumeSampler : sampler;
    const activeTime = usePlumeWindField && plumeSampler ? plumeTimeMs : t;
    if (!activeSampler) return <span className="text-ink-3">{fmtLatLon(cursor.lat, cursor.lon)} · waiting for GFS grid…</span>;
    const s = activeSampler.sample(cursor.lat, cursor.lon, activeTime, level);
    const sfc = level === '10m' ? s : activeSampler.sample(cursor.lat, cursor.lon, activeTime, '10m');
    if (!s) return <span className="text-ink-3">{fmtLatLon(cursor.lat, cursor.lon)} · outside the CONUS wind grid</span>;
    const w = uvToWind(s.u, s.v);
    const z = vorticityAt((la, lo) => activeSampler.uvMs(la, lo, activeTime, level), cursor.lat, cursor.lon, 0.35);
    return (
      <>
        {usePlumeWindField && (
          <>
            <span className="text-[#f472b6]">T+{plumeHour}h</span>
            <Sep />
          </>
        )}
        <span className="text-ink-0">{fmtLatLon(cursor.lat, cursor.lon)}</span>
        <Sep />
        <span className="text-cyan">{LEVEL_INFO[level].short}</span> <b className="text-ink-0">{fmtSpeed(w.speed, unit)}</b> from{' '}
        {compass16(w.fromDeg)} {fmtBearing(w.fromDeg)}° → toward {compass16(w.towardDeg)} {fmtBearing(w.towardDeg)}°
        {Number.isFinite(sfc?.gust) && (
          <>
            <Sep />
            gust <b className="text-amber">{fmtSpeed(sfc!.gust, unit)}</b>
          </>
        )}
        {Number.isFinite(s.pressure) && (
          <>
            <Sep />
            MSLP <b className="text-ink-0">{fmtNum(s.pressure, 1)}</b> hPa
          </>
        )}
        {Number.isFinite(s.cape) && (
          <>
            <Sep />
            CAPE <b className="text-ink-0">{fmtNum(s.cape, 0)}</b> J/kg
          </>
        )}
        <Sep />
        ζ <b className={z > 0 ? 'text-crimson' : 'text-ink-0'}>{fmtZeta(z)}</b>e-5/s
      </>
    );
  }, [cursor, usePlumeWindField, plumeHour, plumeTimeMs, plumeSampler, sampler, t, level, unit]);

  // ---------- feed error banners ----------
  const errors = (Object.keys(status) as FeedKey[]).filter((k) => status[k].state === 'error' && !dismissed[`${k}:${status[k].error}`]);

  const onNexradStatus = useCallback(
    (ok: boolean, msg?: string) => {
      patch('nexrad', ok ? { state: 'ok', updatedAt: Date.now(), error: undefined, detail: 'IEM n0q composite' } : { state: 'error', error: msg });
    },
    [patch],
  );

  return (
    <div className="fixed inset-0 overflow-hidden bg-obsidian text-ink-0">
      <MapView
        frame={frame}
        particles={particles}
        nexradVisible={nexradVisible}
        radarStamp={radarStamp}
        radarOpacity={radarOpacity}
        rvFrames={frames}
        rvActiveIndex={rvActiveIndex}
        alertsGeo={alertsGeo}
        showAlerts={showAlerts}
        spc={spc}
        showSpc={showSpc}
        forecastGeo={forecastGeo}
        showForecast={forecastVisible}
        targets={targets}
        showTargets={showTargets}
        showStates={showStates}
        track={track}
        cone={cone}
        trackColor={modeColor}
        eye={eyeMarker}
        waypoints={wps}
        waypointHtml={waypointHtml}
        alertHtml={alertHtml}
        plume={plumeLayer}
        aqGeo={aqGeo}
        showAq={showAq}
        plumeWaypointHtml={plumeWaypointHtml}
        followPlume={followPlume && plumeOn}
        plumePlaying={plumePlaying}
        follow={follow && !!eye}
        playing={tl.playing}
        identify={identify}
        onPick={onPick}
        onCursor={setCursor}
        onLockTarget={lockTarget}
        onUserPan={() => {
          const wasFollowing = follow || followPlume;
          setFollow(false);
          setFollowPlume(false);
          if (wasFollowing) flash('Follow paused — you moved the map');
        }}
        onNexradStatus={onNexradStatus}
        onReady={(api) => {
          mapApi.current = api;
          if (initialUrl.eye) api.flyTo(initialUrl.eye.lat, initialUrl.eye.lon, 6);
        }}
      />
      <div className="vignette pointer-events-none absolute inset-0" />

      <TopBar
        level={level}
        onLevel={setLevel}
        showStates={showStates}
        onShowStates={setShowStates}
        radar={radar}
        onRadar={onRadarMode}
        plumeOn={plumeOn}
        onPlume={togglePlumeTop}
        showAq={showAq}
        onShowAq={(v) => {
          setShowAq(v);
          flash(`AQ meters (PM2.5) ${v ? 'ON' : 'OFF'}`);
        }}
        status={status}
        now={clock}
        onRefresh={refresh}
        onJump={(lat, lon) => {
          if (follow) setFollow(false);
          mapApi.current?.flyTo(lat, lon, 7);
        }}
        onLock={(lat, lon, label) => {
          lock({ id: null, lat, lon, label, source: 'search', color: '#00f0ff', nws: null });
          if (!follow) mapApi.current?.flyTo(lat, lon, 6.5);
        }}
      />

      {errors.length > 0 && (
        <div
          className="pointer-events-none absolute inset-x-0 z-30 flex flex-col items-center gap-1.5 px-3"
          style={{ top: 'var(--top-offset, 74px)' }}
        >
          {errors.map((k) => (
            <div key={k} role="alert" className="banner pointer-events-auto">
              <AlertTriangle size={14} className="shrink-0 text-amber" />
              <span>
                <b>{FEED_LABELS[k]}</b> feed unavailable ({status[k].error}). Everything else keeps running; retrying on the next refresh.
              </span>
              <button type="button" aria-label="Dismiss" onClick={() => setDismissed((d) => ({ ...d, [`${k}:${status[k].error}`]: true }))}>
                <X size={13} />
              </button>
            </div>
          ))}
        </div>
      )}

      <LeftDeck
        open={leftOpen}
        onOpen={setLeftOpen}
        items={detected}
        lockedId={eye?.id ?? null}
        onLock={lockTarget}
        onPlumeTarget={plumeTarget}
        onFly={(lat, lon) => {
          if (follow) setFollow(false);
          mapApi.current?.flyTo(lat, lon, 6.5);
        }}
        gfsReady={!!grid}
        nwsReady={!!alerts}
        particles={particles}
        onParticles={(p) => setParticles((prev) => ({ ...prev, ...p }))}
        radar={radar}
        onRadar={setRadar}
        radarOpacity={radarOpacity}
        onRadarOpacity={setRadarOpacity}
        showAlerts={showAlerts}
        onShowAlerts={setShowAlerts}
        showSpc={showSpc}
        onShowSpc={setShowSpc}
        showTargets={showTargets}
        onShowTargets={setShowTargets}
        showStates={showStates}
        onShowStates={setShowStates}
        showAq={showAq}
        onShowAq={setShowAq}
        unit={unit}
        onUnit={setUnit}
        plume={plumeUi}
      />

      <RightDeck
        open={rightOpen}
        onOpen={setRightOpen}
        eye={eye}
        pos={pos}
        telemetry={telemetry}
        series={series}
        waypoints={wps}
        mode={mode}
        onMode={setMode}
        follow={follow}
        onFollow={setFollow}
        identify={identify}
        onIdentify={setIdentify}
        onSnap={onSnap}
        onUnlock={unlock}
        onCopyLink={copyLink}
        onFlyWaypoint={(w) => {
          if (follow) setFollow(false);
          mapApi.current?.flyTo(w.lat, w.lon);
        }}
        unit={unit}
        modeColor={modeColor}
        microState={status.micro.state}
        gfsReady={!!grid}
        t={t}
      />

      {identify && (
        <div className="identify-hint">
          <span className="h-2 w-2 animate-ping rounded-full bg-cyan" /> IDENTIFY MODE — click a storm swirl to lock the eye · Esc to cancel
        </div>
      )}

      {toast && (
        <div className="toast" role="status">
          {toast}
        </div>
      )}

      <Timeline
        offsetMin={tl.offsetMin}
        onScrub={tl.scrub}
        playing={tl.playing}
        onPlay={tl.setPlaying}
        speed={tl.speed}
        onSpeed={tl.setSpeed}
        onLive={tl.goLive}
        isLive={tl.isLive}
        t={t}
        radarLabel={radarLabel}
        radarTicks={radarTicks}
        unit={unit}
        levelLabel={LEVEL_INFO[level].label}
        readout={readout}
      />
    </div>
  );
}

function Sep() {
  return <span className="mx-2 text-ink-3">│</span>;
}

