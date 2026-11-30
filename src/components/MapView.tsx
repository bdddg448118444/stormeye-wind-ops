import { useEffect, useRef } from 'react';
import * as maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
// MapLibre 6 runs its tile worker from a separate ES-module file and spawns it
// with `new Worker(url, { type: 'module' })` (falling back to a classic worker
// only if module workers are unsupported). Vite cannot see MapLibre's own
// dynamic `new URL(...)` lookup, so emit the worker as a hashed static asset and
// point MapLibre at it explicitly (works on any sub-path, no CDN).
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import { BASEMAP_STYLE, FALLBACK_STYLE, type RadarFrame, type SpcCollection } from '../api/feeds';
import { NEXRAD_TILES } from '../lib/radarEcho';
import { ParticleEngine, type ParticleOptions } from '../engine/ParticleEngine';
import type { FrameField } from '../lib/grid';
import type { LatLon } from '../lib/geo';
import type { TrackPoint } from '../lib/trajectory';
import type { PlumeLayerState, PlumeWaypoint } from '../lib/plume';
import type { PlumeMaterialId } from '../lib/plumeMaterials';
import { isStatesCollection, stateLabelPoints } from '../lib/usStates';

interface PlumeMapPalette {
  accent: string;
  track: string;
  posFill: string;
  posStroke: string;
  cloud: [string, string, string];
  deposit: [string, string, string, string];
  depositLine: [string, string];
}

const PLUME_PALETTES: Record<PlumeMaterialId, PlumeMapPalette> = {
  pb: {
    accent: '#f472b6',
    track: '#f9a8d4',
    posFill: '#fdf2f8',
    posStroke: '#db2777',
    cloud: ['#a855f7', '#ec4899', '#fbcfe8'],
    deposit: ['#f59e0b', '#f97316', '#ef4444', '#fde047'],
    depositLine: ['#fbbf24', '#fef08a'],
  },
  du: {
    accent: '#a3e635',
    track: '#bef264',
    posFill: '#f7fee7',
    posStroke: '#65a30d',
    cloud: ['#15803d', '#4ade80', '#dcfce7'],
    deposit: ['#854d0e', '#ca8a04', '#eab308', '#fef08a'],
    depositLine: ['#facc15', '#fef9c3'],
  },
  metals: {
    accent: '#38bdf8',
    track: '#7dd3fc',
    posFill: '#f0f9ff',
    posStroke: '#0284c7',
    cloud: ['#0369a1', '#0ea5e9', '#e0f2fe'],
    deposit: ['#312e81', '#4f46e5', '#6366f1', '#c7d2fe'],
    depositLine: ['#818cf8', '#e0e7ff'],
  },
  energetics: {
    accent: '#fb923c',
    track: '#fdba74',
    posFill: '#fff7ed',
    posStroke: '#ea580c',
    cloud: ['#c2410c', '#fb923c', '#ffedd5'],
    deposit: ['#7f1d1d', '#b91c1c', '#ef4444', '#fca5a5'],
    depositLine: ['#f87171', '#fecaca'],
  },
  gas: {
    accent: '#c084fc',
    track: '#d8b4fe',
    posFill: '#faf5ff',
    posStroke: '#9333ea',
    cloud: ['#5b21b6', '#a855f7', '#f3e8ff'],
    deposit: ['#115e59', '#0d9488', '#14b8a6', '#99f6e4'],
    depositLine: ['#2dd4bf', '#ccfbf1'],
  },
};

export interface MapApi {
  flyTo(lat: number, lon: number, zoom?: number): void;
}

export interface EyeMarkerState extends LatLon {
  heading: number;
  speedMs: number;
  label: string;
  color: string;
}

export interface TargetFeature {
  id: string;
  kind: 'cell' | 'vortex';
  lat: number;
  lon: number;
  color: string;
  label: string;
  priority: number;
}

export interface MapViewProps {
  frame: FrameField | null;
  particles: ParticleOptions;
  nexradVisible: boolean;
  radarStamp: number;
  radarOpacity: number;
  rvFrames: RadarFrame[];
  rvActiveIndex: number | null;
  alertsGeo: GeoJSON.FeatureCollection | null;
  showAlerts: boolean;
  spc: SpcCollection | null;
  showSpc: boolean;
  forecastGeo: GeoJSON.FeatureCollection | null;
  showForecast: boolean;
  targets: TargetFeature[];
  showTargets: boolean;
  /** Crisp US state boundaries + names overlay (default on). */
  showStates?: boolean;
  track: TrackPoint[] | null;
  cone: [number, number][] | null;
  trackColor: string;
  eye: EyeMarkerState | null;
  waypoints: TrackPoint[];
  waypointHtml: (p: TrackPoint) => string;
  alertHtml: (props: Record<string, unknown>) => string;
  plume: PlumeLayerState | null;
  /** Ground PM2.5 meters (AirNow + Clarity), from `buildAqGeoJson`. */
  aqGeo: GeoJSON.FeatureCollection | null;
  showAq: boolean;
  plumeWaypointHtml: (p: PlumeWaypoint) => string;
  followPlume: boolean;
  plumePlaying: boolean;
  follow: boolean;
  playing: boolean;
  identify: boolean;
  onPick: (p: LatLon) => void;
  onCursor: (p: LatLon | null) => void;
  onLockTarget: (id: string) => void;
  onUserPan: () => void;
  onNexradStatus: (ok: boolean, msg?: string) => void;
  onReady: (api: MapApi) => void;
}

maplibregl.setWorkerUrl(maplibreWorkerUrl);

// Debug handle exposed in local dev server only (never in public production builds).
const DEBUG = import.meta.env.DEV;

const BASEMAP_TIMEOUT_MS = 12_000;
const CONUS_BOUNDS: [[number, number], [number, number]] = [
  [-124.8, 24.4],
  [-66.9, 49.4],
];

/** Screen padding that keeps CONUS clear of the top bar, timeline and decks. */
function initialPadding() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  const narrow = w <= 900; // decks start collapsed on narrow screens
  // TopBar / Timeline publish their measured heights (useCssVarHeight) in
  // layout effects, which run before this map is created.
  const css = getComputedStyle(document.documentElement);
  const cssPx = (name: string, fallback: number) => parseFloat(css.getPropertyValue(name)) || fallback;
  const pad = {
    top: cssPx('--top-offset', 86),
    bottom: cssPx('--bottom-offset', 140),
    left: narrow ? 16 : 360,
    right: narrow ? 16 : 376,
  };
  // Never let padding swallow the whole viewport on tiny screens.
  if (pad.left + pad.right > w - 480) pad.left = pad.right = 16;
  if (pad.top + pad.bottom > h - 120) pad.top = pad.bottom = 16;
  return pad;
}
const EMPTY: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };
const rvId = (f: RadarFrame) => `rv-${f.time}`;
const nexradUrl = (stamp: number) => `${NEXRAD_TILES}?_=${stamp}`;
// Bundled static asset, resolved against Vite's relative base ('./') so it works
// on root domains, sub-paths and with the offline fallback style.
const STATES_URL = `${import.meta.env.BASE_URL}us-states.geojson`;
const AQ_LAYERS = ['aq-clarity', 'aq-airnow'];
const STATE_LAYERS = ['us-states-casing', 'us-states-line', 'us-state-labels', 'us-state-names'];
/** Below this zoom state labels show the 2-letter code, at/above it the full name. */
const STATE_NAME_ZOOM = 5.2;
type SymbolLayerLike = { id: string; type: string; layout?: { 'text-font'?: unknown } };
const isFontStack = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string');
const safeCssColor = (v: unknown, fallback = '#aaaaaa') => {
  const s = String(v ?? '').trim();
  return /^#[0-9a-fA-F]{3,8}$/.test(s) ? s : fallback;
};
const escHtml = (v: unknown) =>
  String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const fmtUg = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? `${v.toFixed(1)} µg/m³` : '—');

/** Popup body for one AQ meter feature (properties from `buildAqGeoJson`). */
function aqPopupHtml(pr: Record<string, unknown>): string {
  const color = safeCssColor(pr.color);
  const network = pr.network === 'airnow' ? 'EPA AirNow' : 'Clarity Sensor';
  const updated = Number(pr.updatedMs);
  const when = Number.isFinite(updated) && updated > 0
    ? new Date(updated).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })
    : '—';
  const cat = String(pr.category ?? '');
  return `<div class="pop-title" style="--c:${color}">${escHtml(String(pr.name ?? 'AQ meter').slice(0, 80))}</div>
    <div class="pop-grid">
      <span>Network</span><b>${escHtml(network)}</b>
      <span>PM2.5 1h</span><b>${escHtml(fmtUg(pr.pm1h))}</b>
      <span>NowCast</span><b>${escHtml(fmtUg(pr.nowcast))}</b>
      <span>US AQI</span><b style="color:${color}">${escHtml(pr.aqi)} · ${escHtml(cat === 'USG' ? 'Unhealthy for Sensitive Groups' : cat)}</b>
      <span>Updated</span><b>${escHtml(when)}</b>
    </div>
    <div class="pop-hint">PM2.5 = all fine particles (smoke, dust, aerosol), not lead specifically</div>`;
}

function reticleEl(): HTMLDivElement {
  const el = document.createElement('div');
  el.className = 'eye-reticle';
  el.innerHTML = `
    <svg viewBox="-60 -60 120 120" width="120" height="120" aria-hidden="true">
      <g class="ring-outer">
        <circle r="50" fill="none" stroke="var(--eye)" stroke-width="2" stroke-dasharray="18 8 4 8" opacity="0.85"/>
      </g>
      <g class="ring-inner">
        <circle r="34" fill="none" stroke="var(--eye)" stroke-width="1.5" stroke-dasharray="3 6" opacity="0.7"/>
        <path d="M0 -40 L4 -32 L-4 -32 Z M0 40 L4 32 L-4 32 Z M-40 0 L-32 4 L-32 -4 Z M40 0 L32 4 L32 -4 Z" fill="var(--eye)"/>
      </g>
      <line x1="-58" y1="0" x2="-44" y2="0" stroke="var(--eye)" stroke-width="1.5"/>
      <line x1="44" y1="0" x2="58" y2="0" stroke="var(--eye)" stroke-width="1.5"/>
      <line x1="0" y1="-58" x2="0" y2="-44" stroke="var(--eye)" stroke-width="1.5"/>
      <line x1="0" y1="44" x2="0" y2="58" stroke="var(--eye)" stroke-width="1.5"/>
      <g class="heading">
        <line x1="0" y1="0" x2="0" y2="-56" stroke="var(--eye)" stroke-width="2.5" stroke-linecap="round"/>
        <path d="M0 -60 L6 -50 L-6 -50 Z" fill="var(--eye)"/>
      </g>
      <circle class="core-pulse" r="10" fill="var(--eye)" opacity="0.35"/>
      <circle r="4" fill="#fff"/>
      <circle r="7" fill="none" stroke="var(--eye)" stroke-width="2"/>
    </svg>
    <div class="eye-label"></div>`;
  return el;
}

export default function MapView(props: MapViewProps) {
  if (DEBUG) {
    const renderWindow = window as typeof window & { __mapRender?: number };
    renderWindow.__mapRender = (renderWindow.__mapRender ?? 0) + 1;
  }
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const engineRef = useRef<ParticleEngine | null>(null);
  const readyRef = useRef(false);
  const beforeLabels = useRef<string | undefined>(undefined);
  const propsRef = useRef(props);
  propsRef.current = props;
  const eyeMarker = useRef<maplibregl.Marker | null>(null);
  const wpMarkers = useRef<maplibregl.Marker[]>([]);
  const wpPopups = useRef<maplibregl.Popup[]>([]);
  const rvIds = useRef<string[]>([]);
  const plumeMarkers = useRef<maplibregl.Marker[]>([]);
  const plumePopups = useRef<maplibregl.Popup[]>([]);
  const popup = useRef<maplibregl.Popup | null>(null);
  const followFlag = useRef(false);
  const lastNexradStamp = useRef<number | null>(null);
  const lastPlumeMat = useRef<PlumeMaterialId | null>(null);
  const statesGeo = useRef<{ lines: GeoJSON.FeatureCollection; labels: GeoJSON.FeatureCollection } | null>(null);
  /** Basemap's own state-name layers, hidden while our overlay is on (avoids duplicate names). */
  const baseStateLabels = useRef<string[]>([]);

  // ---------- create map once ----------
  useEffect(() => {
    if (DEBUG) {
      const effectWindow = window as typeof window & { __mapEffect?: number };
      effectWindow.__mapEffect = (effectWindow.__mapEffect ?? 0) + 1;
    }
    const map = new maplibregl.Map({
      container: containerRef.current!,
      style: BASEMAP_STYLE,
      // Frame the lower 48 inside the space the HUD decks leave free.
      bounds: CONUS_BOUNDS,
      fitBoundsOptions: { padding: initialPadding() },
      minZoom: 2,
      maxZoom: 13,
      maxPitch: 0,
      dragRotate: false,
      pitchWithRotate: false,
      touchPitch: false,
      boxZoom: false,
      attributionControl: {
        compact: true,
        customAttribution: 'Wind: Open-Meteo GFS · Radar: IEM NEXRAD, RainViewer · Alerts: NOAA/NWS, SPC · AQ: EPA AirNow, USFS AirFire',
      },
    });
    map.touchZoomRotate.disableRotation();
    map.keyboard.disableRotation();
    mapRef.current = map;
    if (DEBUG) {
      const mapWindow = window as typeof window & { __mapInit?: number; __mapDebug?: boolean };
      mapWindow.__mapInit = (mapWindow.__mapInit ?? 0) + 1;
      mapWindow.__mapDebug = true;
    }

    // Wind particles only need the camera, not the basemap: start them now so a
    // slow or failing vector-tile CDN can never hold the streamlines hostage.
    const engine = new ParticleEngine(map);
    engine.setOptions(propsRef.current.particles);
    engine.setField(propsRef.current.frame);
    engineRef.current = engine;

    // State boundaries are a local static file: load once, keep across style swaps.
    let alive = true;
    fetch(STATES_URL)
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((data: unknown) => {
        if (!alive || !isStatesCollection(data)) return;
        statesGeo.current = { lines: data, labels: stateLabelPoints(data) };
        syncStates();
      })
      .catch((e: Error) => console.warn(`[StormEye] US state boundaries unavailable (${e.message})`));

    // Basemap fallback: if the CARTO style JSON errors or has not arrived within
    // BASEMAP_TIMEOUT_MS, swap to a tiny inline style so 'load' still fires and
    // radar / alerts / tracks get added on top of it.
    let styleOk = false;
    let usingFallback = false;
    let announcedReady = false;
    const useFallback = (why: string) => {
      if (styleOk || usingFallback) return;
      usingFallback = true;
      readyRef.current = false;
      rvIds.current = [];
      console.info(`[StormEye] basemap unavailable (${why}); using fallback style`);
      map.setStyle(FALLBACK_STYLE, { diff: false });
    };
    const styleTimer = window.setTimeout(() => useFallback('timeout'), BASEMAP_TIMEOUT_MS);
    map.on('error', (e) => {
      const src = (e as unknown as { sourceId?: string }).sourceId;
      if (src === 'nexrad') {
        lastNexradStamp.current = null;
        propsRef.current.onNexradStatus(false, 'tile load failed');
        return;
      }
      // An error before any style has loaded means the style JSON itself failed.
      if (!styleOk && !src) useFallback(e.error?.message ?? 'style error');
    });
    if (DEBUG) {
      (window as unknown as { __windTracker?: unknown }).__windTracker = {
        map,
        get engine() {
          return engineRef.current;
        },
      };
    }

    map.on('sourcedata', (e) => {
      if (e.sourceId === 'nexrad' && e.isSourceLoaded && e.tile) {
        const stamp = propsRef.current.radarStamp;
        if (lastNexradStamp.current !== stamp) {
          lastNexradStamp.current = stamp;
          propsRef.current.onNexradStatus(true);
        }
      }
    });

    map.on('style.load', () => {
      styleOk = true;
      window.clearTimeout(styleTimer);
      if (map.getSource('nexrad')) return;
      const layers = map.getStyle().layers ?? [];
      beforeLabels.current = layers.find((l) => l.type === 'symbol')?.id;
      const before = beforeLabels.current;
      const p = propsRef.current;

      map.addSource('nexrad', {
        type: 'raster',
        tiles: [nexradUrl(p.radarStamp)],
        tileSize: 256,
        maxzoom: 12,
        attribution: 'NEXRAD © Iowa Environmental Mesonet',
      });
      map.addLayer(
        {
          id: 'nexrad',
          type: 'raster',
          source: 'nexrad',
          paint: { 'raster-opacity': p.radarOpacity, 'raster-fade-duration': 150 },
          layout: { visibility: p.nexradVisible ? 'visible' : 'none' },
        },
        before,
      );

      map.addSource('spc', { type: 'geojson', data: EMPTY });
      map.addLayer(
        {
          id: 'spc-fill',
          type: 'fill',
          source: 'spc',
          paint: { 'fill-color': ['coalesce', ['get', 'fill'], '#888888'], 'fill-opacity': 0.16 },
        },
        before,
      );
      map.addLayer(
        {
          id: 'spc-line',
          type: 'line',
          source: 'spc',
          paint: { 'line-color': ['coalesce', ['get', 'stroke'], '#aaaaaa'], 'line-width': 1.4, 'line-opacity': 0.8 },
        },
        before,
      );

      // Future half of the timeline: broad GFS rain/cloud cells instead of a
      // frozen live-radar frame.
      map.addSource('forecast', { type: 'geojson', data: EMPTY });
      map.addLayer(
        {
          id: 'forecast-glow',
          type: 'circle',
          source: 'forecast',
          layout: { visibility: 'none' },
          paint: {
            'circle-color': [
              'case',
              ['==', ['get', 'kind'], 'cloud'],
              '#a78bfa',
              [
                'interpolate',
                ['linear'],
                ['get', 'intensity'],
                0.12,
                '#22c55e',
                0.35,
                '#84cc16',
                0.6,
                '#facc15',
                0.85,
                '#fb923c',
                1,
                '#ef4444',
              ],
            ],
            'circle-radius': ['interpolate', ['linear'], ['get', 'intensity'], 0.12, 22, 0.5, 32, 1, 50],
            'circle-opacity': 0.26,
            'circle-blur': 1,
          },
        },
        before,
      );
      map.addLayer(
        {
          id: 'forecast-cell',
          type: 'circle',
          source: 'forecast',
          layout: { visibility: 'none' },
          paint: {
            'circle-color': [
              'case',
              ['==', ['get', 'kind'], 'cloud'],
              '#a78bfa',
              [
                'interpolate',
                ['linear'],
                ['get', 'intensity'],
                0.12,
                '#22c55e',
                0.35,
                '#84cc16',
                0.6,
                '#facc15',
                0.85,
                '#fb923c',
                1,
                '#ef4444',
              ],
            ],
            'circle-radius': ['interpolate', ['linear'], ['get', 'intensity'], 0.12, 7, 0.5, 10, 1, 16],
            'circle-opacity': 0.78,
            'circle-stroke-width': 0.7,
            'circle-stroke-opacity': 0.3,
          },
        },
        before,
      );

      map.addSource('alerts', { type: 'geojson', data: EMPTY });
      map.addLayer(
        {
          id: 'alerts-fill',
          type: 'fill',
          source: 'alerts',
          paint: {
            'fill-color': ['get', 'color'],
            'fill-opacity': ['interpolate', ['linear'], ['get', 'prio'], 0, 0.06, 60, 0.16, 100, 0.32],
          },
        },
        before,
      );
      map.addLayer(
        {
          id: 'alerts-line',
          type: 'line',
          source: 'alerts',
          paint: {
            'line-color': ['get', 'color'],
            'line-width': ['interpolate', ['linear'], ['get', 'prio'], 0, 0.6, 60, 1.2, 100, 2.6],
            'line-opacity': 0.9,
          },
        },
        before,
      );

      // US state boundaries: dark casing + bright core. The particle wash sits
      // above the GL canvas with `mix-blend-mode: screen`, which erases dark
      // basemap borders; a bright line on a dark casing survives it.
      const statesVis = p.showStates !== false ? 'visible' : 'none';
      map.addSource('us-states', { type: 'geojson', data: statesGeo.current?.lines ?? EMPTY });
      map.addLayer(
        {
          id: 'us-states-casing',
          type: 'line',
          source: 'us-states',
          layout: { 'line-join': 'round', 'line-cap': 'round', visibility: statesVis },
          paint: {
            'line-color': '#04070d',
            'line-width': ['interpolate', ['linear'], ['zoom'], 3, 2.6, 7, 3.6],
            'line-opacity': 0.85,
          },
        },
        before,
      );
      map.addLayer(
        {
          id: 'us-states-line',
          type: 'line',
          source: 'us-states',
          layout: { 'line-join': 'round', 'line-cap': 'round', visibility: statesVis },
          paint: {
            // Ice-cyan rather than white so borders read apart from the white particle streaks.
            'line-color': '#bae6fd',
            'line-width': ['interpolate', ['linear'], ['zoom'], 3, 1.0, 6, 1.45, 9, 2.0],
            'line-opacity': 0.88,
          },
        },
        before,
      );

      map.addSource('track', { type: 'geojson', data: EMPTY });
      map.addLayer({
        id: 'cone-fill',
        type: 'fill',
        source: 'track',
        filter: ['==', ['get', 'kind'], 'cone'],
        paint: { 'fill-color': ['get', 'color'], 'fill-opacity': 0.12 },
      });
      map.addLayer({
        id: 'cone-line',
        type: 'line',
        source: 'track',
        filter: ['==', ['get', 'kind'], 'cone'],
        paint: { 'line-color': ['get', 'color'], 'line-width': 1.2, 'line-opacity': 0.7, 'line-dasharray': [3, 2] },
      });
      map.addLayer({
        id: 'track-glow',
        type: 'line',
        source: 'track',
        filter: ['==', ['get', 'kind'], 'fwd'],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': ['get', 'color'], 'line-width': 10, 'line-opacity': 0.22, 'line-blur': 6 },
      });
      map.addLayer({
        id: 'track-line',
        type: 'line',
        source: 'track',
        filter: ['==', ['get', 'kind'], 'fwd'],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': '#ffffff', 'line-width': 2.4, 'line-opacity': 0.95 },
      });
      map.addLayer({
        id: 'track-past',
        type: 'line',
        source: 'track',
        filter: ['==', ['get', 'kind'], 'past'],
        layout: { 'line-cap': 'round' },
        paint: { 'line-color': ['get', 'color'], 'line-width': 2, 'line-opacity': 0.6, 'line-dasharray': [1, 2] },
      });

      // IAAAP plume: cumulative ground deposition under the airborne aerosol
      // cloud, with the mass-centroid track, source and current centroid on top.
      map.addSource('plume', { type: 'geojson', data: EMPTY });
      map.addLayer({
        id: 'plume-deposit-fill',
        type: 'fill',
        source: 'plume',
        filter: ['==', ['get', 'kind'], 'deposit'],
        paint: {
          'fill-color': ['interpolate', ['linear'], ['get', 'rel'], 0, '#f59e0b', 0.45, '#f97316', 0.82, '#ef4444', 1, '#fde047'],
          // Trace cells (rel ~0, <= 10^-4 of the peak load) stay a whisper so
          // the heavy near-source fallout is what reads first.
          'fill-opacity': ['interpolate', ['linear'], ['get', 'rel'], 0, 0.07, 0.35, 0.3, 0.7, 0.6, 1, 0.85],
          'fill-antialias': false,
        },
      });
      map.addLayer({
        id: 'plume-deposit-line',
        type: 'line',
        source: 'plume',
        filter: ['==', ['get', 'kind'], 'deposit'],
        paint: {
          'line-color': ['interpolate', ['linear'], ['get', 'rel'], 0, '#fbbf24', 1, '#fef08a'],
          'line-width': 0.8,
          'line-opacity': ['interpolate', ['linear'], ['get', 'rel'], 0, 0.04, 0.5, 0.35, 1, 0.75],
        },
      });
      map.addLayer({
        id: 'plume-cloud-fill',
        type: 'fill',
        source: 'plume',
        filter: ['==', ['get', 'kind'], 'cloud'],
        paint: {
          'fill-color': ['interpolate', ['linear'], ['get', 'rel'], 0, '#a855f7', 0.5, '#ec4899', 1, '#fbcfe8'],
          'fill-opacity': ['interpolate', ['linear'], ['get', 'rel'], 0, 0.1, 0.5, 0.42, 1, 0.72],
          'fill-antialias': false,
        },
      });
      map.addLayer({
        id: 'plume-cloud-line',
        type: 'line',
        source: 'plume',
        filter: ['==', ['get', 'kind'], 'cloud'],
        paint: {
          'line-color': '#f472b6',
          'line-width': 0.75,
          'line-opacity': ['interpolate', ['linear'], ['get', 'rel'], 0, 0.08, 1, 0.6],
        },
      });
      // Compare-all materials mode: all 5 filters layered lightest -> heaviest
      // (Gas -> RDX/Soot -> Metals -> Pb -> DU) in their signature colours.
      map.addLayer({
        id: 'plume-compare-deposit-fill',
        type: 'fill',
        source: 'plume',
        filter: ['==', ['get', 'kind'], 'compare-deposit'],
        paint: {
          'fill-color': ['get', 'color'],
          // One scale shared by all five materials (share of each release per
          // cell), so only genuinely heavy fallout is bright.
          'fill-opacity': ['interpolate', ['linear'], ['get', 'rel'], 0, 0.04, 0.5, 0.22, 1, 0.5],
          'fill-antialias': false,
        },
      });
      map.addLayer({
        id: 'plume-compare-deposit-line',
        type: 'line',
        source: 'plume',
        filter: ['==', ['get', 'kind'], 'compare-deposit'],
        paint: {
          'line-color': ['get', 'color'],
          'line-width': 0.9,
          'line-opacity': ['interpolate', ['linear'], ['get', 'rel'], 0, 0.03, 0.5, 0.3, 1, 0.8],
        },
      });
      map.addLayer({
        id: 'plume-compare-cloud-fill',
        type: 'fill',
        source: 'plume',
        filter: ['==', ['get', 'kind'], 'compare-cloud'],
        paint: {
          'fill-color': ['get', 'color'],
          'fill-opacity': ['interpolate', ['linear'], ['get', 'rel'], 0, 0.05, 0.5, 0.28, 1, 0.55],
          'fill-antialias': false,
        },
      });
      map.addLayer({
        id: 'plume-compare-cloud-line',
        type: 'line',
        source: 'plume',
        filter: ['==', ['get', 'kind'], 'compare-cloud'],
        paint: {
          'line-color': ['get', 'color'],
          'line-width': 1.15,
          'line-opacity': ['interpolate', ['linear'], ['get', 'rel'], 0, 0.1, 1, 0.85],
        },
      });
      map.addLayer({
        id: 'plume-compare-track',
        type: 'line',
        source: 'plume',
        filter: ['==', ['get', 'kind'], 'compare-track'],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': ['get', 'color'],
          'line-width': 2,
          'line-opacity': 0.85,
        },
      });
      map.addLayer({
        id: 'plume-compare-pos',
        type: 'circle',
        source: 'plume',
        filter: ['==', ['get', 'kind'], 'compare-pos'],
        paint: {
          'circle-color': ['get', 'color'],
          'circle-radius': 5.5,
          'circle-stroke-color': '#060a14',
          'circle-stroke-width': 1.8,
        },
      });
      // Multi-model check: ECMWF (amber) and GEM (sky blue) centroid tracks,
      // flown at the GFS plume's own median height, under the GFS track.
      map.addLayer({
        id: 'ensemble-track',
        type: 'line',
        source: 'plume',
        filter: ['==', ['get', 'kind'], 'ensemble-track'],
        layout: { 'line-cap': 'butt', 'line-join': 'round' },
        paint: {
          'line-color': ['get', 'color'],
          'line-width': 1.8,
          'line-opacity': ['case', ['==', ['get', 'segment'], 'forecast'], 0.6, 0.85],
          'line-dasharray': [2, 2],
        },
      });
      map.addLayer({
        id: 'ensemble-wp',
        type: 'circle',
        source: 'plume',
        filter: ['==', ['get', 'kind'], 'ensemble-wp'],
        paint: {
          'circle-color': ['get', 'color'],
          'circle-radius': 3.6,
          'circle-opacity': 0.9,
          'circle-stroke-color': '#0b0610',
          'circle-stroke-width': 1.2,
        },
      });
      map.addLayer({
        id: 'plume-track-glow',
        type: 'line',
        source: 'plume',
        filter: ['in', ['get', 'kind'], ['literal', ['track', 'track-past']]],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': '#f472b6', 'line-width': 8, 'line-opacity': 0.18, 'line-blur': 5 },
      });
      map.addLayer({
        id: 'plume-track-past',
        type: 'line',
        source: 'plume',
        filter: ['==', ['get', 'kind'], 'track-past'],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': '#ffffff', 'line-width': 2.2, 'line-opacity': 0.92 },
      });
      map.addLayer({
        id: 'plume-track',
        type: 'line',
        source: 'plume',
        filter: ['==', ['get', 'kind'], 'track'],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': '#f9a8d4', 'line-width': 1.6, 'line-opacity': 0.85, 'line-dasharray': [3, 2] },
      });
      map.addLayer({
        id: 'plume-source',
        type: 'circle',
        source: 'plume',
        filter: ['==', ['get', 'kind'], 'source'],
        paint: {
          'circle-color': '#0b0610',
          'circle-radius': 6,
          'circle-stroke-color': '#fde047',
          'circle-stroke-width': 2.2,
        },
      });
      map.addLayer({
        id: 'plume-pos',
        type: 'circle',
        source: 'plume',
        filter: ['==', ['get', 'kind'], 'pos'],
        paint: {
          'circle-color': '#fdf2f8',
          'circle-radius': 4.5,
          'circle-stroke-color': '#db2777',
          'circle-stroke-width': 2,
        },
      });
      // Observation evidence: a neon ring where the plume actually was, and a
      // hairline back to the model position it disagreed with. Read-only
      // overlay - it never moves a particle by itself.
      map.addLayer({
        id: 'plume-obs-link-glow',
        type: 'line',
        source: 'plume',
        filter: ['==', ['get', 'kind'], 'obs-link'],
        paint: {
          'line-color': ['get', 'color'],
          'line-width': 6,
          'line-opacity': 0.22,
          'line-blur': 5,
        },
      });
      map.addLayer({
        id: 'plume-obs-link',
        type: 'line',
        source: 'plume',
        filter: ['==', ['get', 'kind'], 'obs-link'],
        paint: {
          'line-color': ['get', 'color'],
          'line-width': 1.1,
          'line-opacity': 0.75,
          'line-dasharray': [2, 2],
        },
      });
      map.addLayer({
        id: 'plume-obs-halo',
        type: 'circle',
        source: 'plume',
        filter: ['==', ['get', 'kind'], 'obs-anchor'],
        paint: {
          'circle-color': ['get', 'color'],
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 3, 10, 8, 20],
          'circle-opacity': 0.32,
          'circle-blur': 1,
        },
      });
      map.addLayer({
        id: 'plume-obs-core',
        type: 'circle',
        source: 'plume',
        filter: ['==', ['get', 'kind'], 'obs-anchor'],
        paint: {
          'circle-color': '#04070d',
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 3, 3.4, 8, 5.4],
          'circle-stroke-color': ['get', 'color'],
          'circle-stroke-width': 1.8,
        },
      });

      // State names sit above the basemap's labels but below tracks/targets.
      // Only with a glyph server (the offline FALLBACK_STYLE has none), and only
      // with a font stack the basemap already uses, so glyph requests never 404.
      const symbolLayers = layers.filter((l) => l.type === 'symbol') as SymbolLayerLike[];
      baseStateLabels.current = symbolLayers.filter((l) => /(^|_)state/.test(l.id)).map((l) => l.id);
      const fontStack =
        [...symbolLayers.filter((l) => baseStateLabels.current.includes(l.id)), symbolLayers[0]]
          .map((l) => l?.layout?.['text-font'])
          .find(isFontStack) ?? null;
      map.addSource('us-state-labels', { type: 'geojson', data: statesGeo.current?.labels ?? EMPTY });
      if (map.getStyle().glyphs && fontStack) {
        // Two layers split by (fractional) min/maxzoom: symbol layout props such
        // as text-field are evaluated at integer tile zooms, so a single
        // ['step', ['zoom'], .., 5.2, ..] would only switch at z6.
        const labelLayer = (id: string, field: maplibregl.ExpressionSpecification, spacing: number, zoom: { minzoom?: number; maxzoom?: number }) =>
          map.addLayer(
            {
              id,
              type: 'symbol',
              source: 'us-state-labels',
              ...zoom,
              layout: {
                visibility: statesVis,
                'text-field': field,
                'text-font': fontStack,
                'text-size': ['interpolate', ['linear'], ['zoom'], 3, 10, 5.2, 11.5, 8, 15],
                'text-letter-spacing': spacing,
                'text-max-width': 7,
                'text-allow-overlap': false,
                'text-padding': 2,
              },
              paint: {
                'text-color': '#e2e8f0',
                'text-halo-color': '#04070d',
                'text-halo-width': 2,
                'text-halo-blur': 0.4,
              },
            },
            'cone-fill',
          );
        labelLayer('us-state-labels', ['get', 'abbr'], 0.08, { maxzoom: STATE_NAME_ZOOM });
        labelLayer('us-state-names', ['upcase', ['get', 'name']], 0.16, { minzoom: STATE_NAME_ZOOM });
        map.addLayer({
          id: 'plume-source-label',
          type: 'symbol',
          source: 'plume',
          filter: ['==', ['get', 'kind'], 'source'],
          layout: {
            'text-field': ['get', 'label'],
            'text-font': fontStack,
            'text-size': 11,
            'text-anchor': 'left',
            'text-offset': [0.9, 0],
            'text-allow-overlap': true,
          },
          paint: { 'text-color': '#fde68a', 'text-halo-color': '#04070d', 'text-halo-width': 2 },
        });
        map.addLayer({
          id: 'plume-obs-label',
          type: 'symbol',
          source: 'plume',
          filter: ['==', ['get', 'kind'], 'obs-anchor'],
          layout: {
            'text-field': ['concat', '+', ['to-string', ['get', 'hour']], 'h'],
            'text-font': fontStack,
            'text-size': 9.5,
            'text-anchor': 'top',
            'text-offset': [0, 0.7],
            'text-allow-overlap': true,
          },
          paint: { 'text-color': ['get', 'color'], 'text-halo-color': '#04070d', 'text-halo-width': 1.6 },
        });
        map.addLayer({
          id: 'plume-compare-label',
          type: 'symbol',
          source: 'plume',
          filter: ['==', ['get', 'kind'], 'compare-pos'],
          layout: {
            'text-field': ['get', 'label'],
            'text-font': fontStack,
            'text-size': 10.5,
            'text-anchor': 'left',
            'text-offset': [0.85, 0],
            'text-allow-overlap': false,
            'text-padding': 2,
          },
          paint: { 'text-color': ['get', 'color'], 'text-halo-color': '#04070d', 'text-halo-width': 2 },
        });
      }

      // Ground PM2.5 meters: Clarity low-cost sensors under the regulatory
      // AirNow monitors, both coloured by US AQI.
      const aqVis = p.showAq ? 'visible' : 'none';
      map.addSource('aq-meters', { type: 'geojson', data: EMPTY });
      map.addLayer({
        id: 'aq-clarity',
        type: 'circle',
        source: 'aq-meters',
        filter: ['==', ['get', 'network'], 'clarity'],
        layout: { visibility: aqVis },
        paint: {
          'circle-color': ['get', 'color'],
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 3, 2.6, 6, 4, 10, 6.5],
          'circle-opacity': 0.85,
          'circle-stroke-color': '#04070d',
          'circle-stroke-width': 0.8,
          'circle-stroke-opacity': 0.8,
        },
      });
      map.addLayer({
        id: 'aq-airnow',
        type: 'circle',
        source: 'aq-meters',
        filter: ['==', ['get', 'network'], 'airnow'],
        layout: { visibility: aqVis },
        paint: {
          'circle-color': ['get', 'color'],
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 3, 3.6, 6, 5.5, 10, 8.5],
          'circle-opacity': 0.95,
          'circle-stroke-color': '#ffffff',
          'circle-stroke-width': 1.4,
        },
      });

      map.addSource('targets', { type: 'geojson', data: EMPTY });
      map.addLayer({
        id: 'targets-halo',
        type: 'circle',
        source: 'targets',
        paint: {
          'circle-color': ['get', 'color'],
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 3, 9, 8, 16],
          'circle-opacity': 0.18,
          'circle-blur': 0.6,
        },
      });
      map.addLayer({
        id: 'targets-core',
        type: 'circle',
        source: 'targets',
        paint: {
          'circle-color': '#070b12',
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 3, 3.5, 8, 6],
          'circle-stroke-color': ['get', 'color'],
          'circle-stroke-width': 2,
        },
      });

      // Phones: start the compact attribution collapsed to its (i) button, as
      // MapLibre itself does after the first drag, so it does not cover the map.
      if (map.getContainer().clientWidth <= 640) {
        const attrib = map.getContainer().querySelector('.maplibregl-ctrl-attrib.maplibregl-compact');
        attrib?.removeAttribute('open');
        attrib?.classList.remove('maplibregl-compact-show');
      }
      map.getContainer().querySelectorAll<HTMLAnchorElement>('.maplibregl-ctrl-attrib a').forEach((a) => {
        a.rel = 'noopener noreferrer';
      });

      readyRef.current = true;
      rvIds.current = [];
      syncAll();
      if (!announcedReady) {
        announcedReady = true;
        propsRef.current.onReady({
          flyTo: (lat, lon, zoom) => map.flyTo({ center: [lon, lat], zoom: zoom ?? Math.max(map.getZoom(), 6.5), speed: 1.6 }),
        });
      }
    });

    // Cursor telemetry (rAF throttled).
    let pending: LatLon | null | undefined;
    let raf = 0;
    const flush = () => {
      raf = 0;
      if (pending !== undefined) propsRef.current.onCursor(pending);
      pending = undefined;
    };
    map.on('mousemove', (e) => {
      pending = { lat: e.lngLat.lat, lon: e.lngLat.lng };
      if (!raf) raf = requestAnimationFrame(flush);
    });
    const canvasCtr = map.getCanvasContainer();
    const onLeave = () => {
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
      pending = undefined;
      propsRef.current.onCursor(null);
    };
    canvasCtr.addEventListener('mouseleave', onLeave);

    map.on('dragstart', () => {
      if (followFlag.current) propsRef.current.onUserPan();
    });

    map.on('click', (e) => {
      const p = propsRef.current;
      if (p.identify || e.originalEvent.shiftKey) {
        p.onPick({ lat: e.lngLat.lat, lon: e.lngLat.lng });
        return;
      }
      if (!readyRef.current) return;
      const pad = 6;
      const box: [maplibregl.PointLike, maplibregl.PointLike] = [
        [e.point.x - pad, e.point.y - pad],
        [e.point.x + pad, e.point.y + pad],
      ];
      const tgt = map.queryRenderedFeatures(box, { layers: ['targets-core', 'targets-halo'] });
      if (tgt.length) {
        p.onLockTarget(String(tgt[0].properties.id));
        return;
      }
      const aqLayers = AQ_LAYERS.filter((id) => map.getLayer(id));
      const aqHit = aqLayers.length ? map.queryRenderedFeatures(box, { layers: aqLayers }) : [];
      if (aqHit.length) {
        // Regulatory monitors win over a co-located low-cost sensor.
        const best = aqHit.find((h) => h.layer.id === 'aq-airnow') ?? aqHit[0];
        popup.current?.remove();
        popup.current = new maplibregl.Popup({ maxWidth: '320px', className: 'tac-popup' })
          .setLngLat(e.lngLat)
          .setHTML(aqPopupHtml(best.properties as Record<string, unknown>))
          .addTo(map);
        return;
      }
      const hits = map.queryRenderedFeatures(e.point, { layers: ['alerts-fill', 'spc-fill'] });
      const alert = hits.find((h) => h.layer.id === 'alerts-fill');
      const spcHit = hits.find((h) => h.layer.id === 'spc-fill');
      let html = '';
      if (alert) html = p.alertHtml(alert.properties);
      else if (spcHit) {
        const pr = spcHit.properties as Record<string, string>;
        html = `<div class="pop-title" style="--c:${safeCssColor(pr.stroke)}">SPC DAY 1 · ${escHtml(pr.LABEL ?? '')}</div><div class="pop-body">${escHtml(pr.LABEL2 ?? 'Convective outlook')}</div><div class="pop-hint">Shift+Click to lock an eye here</div>`;
      }
      popup.current?.remove();
      if (html) {
        popup.current = new maplibregl.Popup({ maxWidth: '340px', className: 'tac-popup' })
          .setLngLat(e.lngLat)
          .setHTML(html)
          .addTo(map);
      }
    });
    for (const id of ['targets-core', 'targets-halo', 'alerts-fill', ...AQ_LAYERS]) {
      map.on('mouseenter', id, () => {
        if (!propsRef.current.identify) map.getCanvas().style.cursor = 'pointer';
      });
      map.on('mouseleave', id, () => {
        map.getCanvas().style.cursor = propsRef.current.identify ? 'crosshair' : '';
      });
    }

    return () => {
      alive = false;
      cancelAnimationFrame(raf);
      window.clearTimeout(styleTimer);
      canvasCtr.removeEventListener('mouseleave', onLeave);
      wpPopups.current.forEach((p) => p.remove());
      wpPopups.current = [];
      wpMarkers.current.forEach((m) => m.remove());
      wpMarkers.current = [];
      eyeMarker.current?.remove();
      eyeMarker.current = null;
      popup.current?.remove();
      popup.current = null;
      rvIds.current = [];
      followFlag.current = false;
      lastNexradStamp.current = null;
      engineRef.current?.destroy();
      engineRef.current = null;
      readyRef.current = false;
      map.remove();
      mapRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---------- sync helpers ----------
  function setData(id: string, data: GeoJSON.FeatureCollection) {
    const src = mapRef.current?.getSource(id) as maplibregl.GeoJSONSource | undefined;
    src?.setData(data);
  }

  function syncRadar() {
    const map = mapRef.current;
    if (!map || !readyRef.current) return;
    const p = propsRef.current;
    map.setLayoutProperty('nexrad', 'visibility', p.nexradVisible ? 'visible' : 'none');
    map.setPaintProperty('nexrad', 'raster-opacity', p.radarOpacity);
    const want = p.rvFrames.map(rvId);
    // Remove stale frames.
    for (const id of rvIds.current) {
      if (!want.includes(id)) {
        if (map.getLayer(id)) map.removeLayer(id);
        if (map.getSource(id)) map.removeSource(id);
      }
    }
    const active = p.rvActiveIndex;
    p.rvFrames.forEach((f, i) => {
      const id = rvId(f);
      // Only create loop layers once the loop is actually used (saves bandwidth).
      if (!map.getSource(id)) {
        if (active === null) return;
        map.addSource(id, {
          type: 'raster',
          tiles: [f.url],
          tileSize: 256,
          maxzoom: 7,
          attribution: 'Radar loop © RainViewer',
        });
        map.addLayer(
          {
            id,
            type: 'raster',
            source: id,
            paint: { 'raster-opacity': 0, 'raster-fade-duration': 0 },
            layout: { visibility: 'none' },
          },
          'nexrad',
        );
      }
      map.setLayoutProperty(id, 'visibility', active === null ? 'none' : 'visible');
      map.setPaintProperty(id, 'raster-opacity', i === active ? p.radarOpacity : 0);
    });

    rvIds.current = want.filter((id) => !!map.getSource(id));
  }

  function syncForecast() {
    const map = mapRef.current;
    if (!map || !readyRef.current) return;
    const p = propsRef.current;
    setData('forecast', p.forecastGeo ?? EMPTY);
    for (const id of ['forecast-glow', 'forecast-cell']) {
      map.setLayoutProperty(id, 'visibility', p.showForecast ? 'visible' : 'none');
    }
  }

  function syncAll() {
    const p = propsRef.current;
    syncRadar();
    const map = mapRef.current!;
    setData('alerts', p.alertsGeo ?? EMPTY);
    setData('spc', (p.spc as unknown as GeoJSON.FeatureCollection) ?? EMPTY);
    syncForecast();
    for (const id of ['alerts-fill', 'alerts-line']) map.setLayoutProperty(id, 'visibility', p.showAlerts ? 'visible' : 'none');
    for (const id of ['spc-fill', 'spc-line']) map.setLayoutProperty(id, 'visibility', p.showSpc ? 'visible' : 'none');
    syncStates();
    syncTargets();
    syncTrack();
    syncEye();
    syncWaypoints();
    syncPlume();
    syncPlumeWaypoints();
    syncAq();
  }

  function syncAq() {
    const map = mapRef.current;
    if (!map || !readyRef.current) return;
    const p = propsRef.current;
    setData('aq-meters', p.showAq ? (p.aqGeo ?? EMPTY) : EMPTY);
    for (const id of AQ_LAYERS) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', p.showAq ? 'visible' : 'none');
  }

  function syncStates() {
    if (!readyRef.current || !statesGeo.current) return;
    setData('us-states', statesGeo.current.lines);
    setData('us-state-labels', statesGeo.current.labels);
    syncStatesVisibility();
  }

  function syncStatesVisibility() {
    const map = mapRef.current;
    if (!map || !readyRef.current) return;
    const on = propsRef.current.showStates !== false;
    for (const id of STATE_LAYERS) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
    // Swap out the basemap's own state names only while ours can actually draw.
    const ours = on && !!statesGeo.current && !!map.getLayer('us-state-labels');
    for (const id of baseStateLabels.current) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', ours ? 'none' : 'visible');
  }

  function syncTargets() {
    if (!readyRef.current) return;
    const p = propsRef.current;
    setData('targets', {
      type: 'FeatureCollection',
      features: p.showTargets
        ? p.targets.map((t) => ({
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [t.lon, t.lat] },
            properties: { id: t.id, color: t.color, label: t.label, kind: t.kind },
          }))
        : [],
    });
  }

  function syncTrack() {
    if (!readyRef.current) return;
    const p = propsRef.current;
    const features: GeoJSON.Feature[] = [];
    if (p.track && p.track.length > 1) {
      if (p.cone && p.cone.length > 3) {
        features.push({
          type: 'Feature',
          geometry: { type: 'Polygon', coordinates: [p.cone] },
          properties: { kind: 'cone', color: p.trackColor },
        });
      }
      const fwd = p.track.filter((q) => q.leadH >= 0).map((q) => [q.lon, q.lat]);
      const past = p.track.filter((q) => q.leadH <= 0).map((q) => [q.lon, q.lat]);
      if (fwd.length > 1)
        features.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: fwd }, properties: { kind: 'fwd', color: p.trackColor } });
      if (past.length > 1)
        features.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: past }, properties: { kind: 'past', color: p.trackColor } });
    }
    setData('track', { type: 'FeatureCollection', features });
  }

  function syncEye() {
    const map = mapRef.current;
    if (!map || !readyRef.current) return;
    const eye = propsRef.current.eye;
    if (!eye) {
      eyeMarker.current?.remove();
      eyeMarker.current = null;
      return;
    }
    if (!eyeMarker.current) {
      eyeMarker.current = new maplibregl.Marker({ element: reticleEl(), anchor: 'center' }).setLngLat([eye.lon, eye.lat]).addTo(map);
    }
    const el = eyeMarker.current.getElement();
    el.style.setProperty('--eye', safeCssColor(eye.color, '#00f0ff'));
    el.style.setProperty('--heading', `${Number.isFinite(eye.heading) ? eye.heading : 0}deg`);
    el.classList.toggle('moving', eye.speedMs > 0.5);
    const label = el.querySelector('.eye-label');
    if (label && label.textContent !== eye.label) label.textContent = eye.label;
    eyeMarker.current.setLngLat([eye.lon, eye.lat]);
  }

  function syncWaypoints() {
    const map = mapRef.current;
    if (!map || !readyRef.current) return;
    wpPopups.current.forEach((p) => p.remove());
    wpPopups.current = [];
    wpMarkers.current.forEach((m) => m.remove());
    const p = propsRef.current;
    const pops: maplibregl.Popup[] = [];
    wpMarkers.current = p.waypoints.map((w) => {
      const el = document.createElement('button');
      el.className = 'waypoint';
      el.style.setProperty('--c', p.trackColor);
      el.innerHTML = `<span class="dot"></span><span class="tag">+${w.leadH}h</span>`;
      el.setAttribute('aria-label', `Waypoint plus ${w.leadH} hours`);
      const pop = new maplibregl.Popup({ offset: 12, maxWidth: '300px', className: 'tac-popup', closeButton: false }).setHTML(
        p.waypointHtml(w),
      );
      pops.push(pop);
      el.addEventListener('mouseenter', () => pop.setLngLat([w.lon, w.lat]).addTo(map));
      el.addEventListener('mouseleave', () => pop.remove());
      el.addEventListener('click', (ev) => {
        ev.stopPropagation();
        pop.setLngLat([w.lon, w.lat]).addTo(map);
      });
      return new maplibregl.Marker({ element: el, anchor: 'center' }).setLngLat([w.lon, w.lat]).addTo(map);
    });
    wpPopups.current = pops;
  }

  function syncPlumePalette(mat: PlumeMaterialId) {
    const map = mapRef.current;
    if (!map || !readyRef.current) return;
    if (lastPlumeMat.current === mat) return;
    lastPlumeMat.current = mat;
    const pal = PLUME_PALETTES[mat] ?? PLUME_PALETTES.pb;
    if (map.getLayer('plume-deposit-fill')) {
      map.setPaintProperty('plume-deposit-fill', 'fill-color', [
        'interpolate', ['linear'], ['get', 'rel'],
        0, pal.deposit[0], 0.45, pal.deposit[1], 0.82, pal.deposit[2], 1, pal.deposit[3],
      ]);
    }
    if (map.getLayer('plume-deposit-line')) {
      map.setPaintProperty('plume-deposit-line', 'line-color', [
        'interpolate', ['linear'], ['get', 'rel'],
        0, pal.depositLine[0], 1, pal.depositLine[1],
      ]);
    }
    if (map.getLayer('plume-cloud-fill')) {
      map.setPaintProperty('plume-cloud-fill', 'fill-color', [
        'interpolate', ['linear'], ['get', 'rel'],
        0, pal.cloud[0], 0.5, pal.cloud[1], 1, pal.cloud[2],
      ]);
    }
    if (map.getLayer('plume-cloud-line')) map.setPaintProperty('plume-cloud-line', 'line-color', pal.accent);
    if (map.getLayer('plume-track-glow')) map.setPaintProperty('plume-track-glow', 'line-color', pal.accent);
    if (map.getLayer('plume-track')) map.setPaintProperty('plume-track', 'line-color', pal.track);
    if (map.getLayer('plume-pos')) {
      map.setPaintProperty('plume-pos', 'circle-color', pal.posFill);
      map.setPaintProperty('plume-pos', 'circle-stroke-color', pal.posStroke);
    }
  }

  function syncPlume() {
    if (!readyRef.current) return;
    const plume = propsRef.current.plume;
    const features: GeoJSON.Feature[] = [];
    if (plume) {
      syncPlumePalette(plume.stats.material);
      if (plume.compareMaterials) {
        features.push(...plume.compareMaterials.features);
        if (plume.showEnsemble && plume.ensemble) features.push(...plume.ensemble.features);
        features.push(...plume.anchors.features);
        features.push({
          type: 'Feature',
          properties: { kind: 'source', label: plume.source.label },
          geometry: { type: 'Point', coordinates: [plume.source.lon, plume.source.lat] },
        });
      } else {
        if (plume.showDeposit) features.push(...plume.deposition.features);
        if (plume.showCloud) features.push(...plume.cloud.features);
        if (plume.showEnsemble && plume.ensemble) features.push(...plume.ensemble.features);
        features.push(...plume.track.features);
        features.push(...plume.anchors.features);
        features.push({
          type: 'Feature',
          properties: { kind: 'source', label: plume.source.label },
          geometry: { type: 'Point', coordinates: [plume.source.lon, plume.source.lat] },
        });
        if (plume.pos) {
          features.push({
            type: 'Feature',
            properties: { kind: 'pos' },
            geometry: { type: 'Point', coordinates: [plume.pos.lon, plume.pos.lat] },
          });
        }
      }
    }
    setData('plume', { type: 'FeatureCollection', features });
  }

  function syncPlumeWaypoints() {
    const map = mapRef.current;
    if (!map || !readyRef.current) return;
    plumePopups.current.forEach((p) => p.remove());
    plumePopups.current = [];
    plumeMarkers.current.forEach((m) => m.remove());
    const plume = propsRef.current.plume;
    // In Compare-All mode, each material already draws its own track + labelled centroid dot.
    if (!plume || plume.compareMaterials) {
      plumeMarkers.current = [];
      return;
    }
    const pal = PLUME_PALETTES[plume.stats.material] ?? PLUME_PALETTES.pb;
    const pops: maplibregl.Popup[] = [];
    plumeMarkers.current = plume.waypoints.map((w) => {
      const el = document.createElement('button');
      el.className = 'waypoint plume-waypoint';
      el.style.setProperty('--c', pal.accent);
      el.innerHTML = `<span class="dot"></span><span class="tag">+${w.leadH}h</span>`;
      el.setAttribute('aria-label', `Plume waypoint plus ${w.leadH} hours`);
      const pop = new maplibregl.Popup({ offset: 12, maxWidth: '300px', className: 'tac-popup', closeButton: false }).setHTML(
        propsRef.current.plumeWaypointHtml(w),
      );
      pops.push(pop);
      el.addEventListener('mouseenter', () => pop.setLngLat([w.lon, w.lat]).addTo(map));
      el.addEventListener('mouseleave', () => pop.remove());
      el.addEventListener('click', (ev) => {
        ev.stopPropagation();
        pop.setLngLat([w.lon, w.lat]).addTo(map);
      });
      return new maplibregl.Marker({ element: el, anchor: 'center' }).setLngLat([w.lon, w.lat]).addTo(map);
    });
    plumePopups.current = pops;
  }

  // ---------- prop effects ----------
  useEffect(() => {
    engineRef.current?.setField(props.frame);
  }, [props.frame]);

  useEffect(() => {
    engineRef.current?.setOptions(props.particles);
  }, [props.particles]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !readyRef.current) return;
    (map.getSource('nexrad') as maplibregl.RasterTileSource | undefined)?.setTiles([nexradUrl(props.radarStamp)]);
  }, [props.radarStamp]);

  useEffect(syncRadar, [props.nexradVisible, props.radarOpacity, props.rvFrames, props.rvActiveIndex]);

  useEffect(() => {
    if (!readyRef.current) return;
    setData('alerts', props.alertsGeo ?? EMPTY);
    const map = mapRef.current!;
    for (const id of ['alerts-fill', 'alerts-line']) map.setLayoutProperty(id, 'visibility', props.showAlerts ? 'visible' : 'none');
  }, [props.alertsGeo, props.showAlerts]);

  useEffect(() => {
    if (!readyRef.current) return;
    setData('spc', (props.spc as unknown as GeoJSON.FeatureCollection) ?? EMPTY);
    const map = mapRef.current!;
    for (const id of ['spc-fill', 'spc-line']) map.setLayoutProperty(id, 'visibility', props.showSpc ? 'visible' : 'none');
  }, [props.spc, props.showSpc]);

  useEffect(() => {
    if (!readyRef.current) return;
    syncForecast();
  }, [props.forecastGeo, props.showForecast]);

  useEffect(syncStatesVisibility, [props.showStates]);
  useEffect(syncTargets, [props.targets, props.showTargets]);
  useEffect(syncTrack, [props.track, props.cone, props.trackColor]);
  useEffect(syncEye, [props.eye]);
  useEffect(syncWaypoints, [props.waypoints, props.trackColor, props.waypointHtml]);
  useEffect(syncPlume, [props.plume]);
  useEffect(syncAq, [props.aqGeo, props.showAq]);
  const compareActive = Boolean(props.plume?.compareMaterials);
  useEffect(syncPlumeWaypoints, [props.plume?.waypoints, props.plume?.stats.material, compareActive, props.plumeWaypointHtml]);

  useEffect(() => {
    const map = mapRef.current;
    if (map) map.getCanvas().style.cursor = props.identify ? 'crosshair' : '';
  }, [props.identify]);

  // Follow-eye camera.
  const eyeLat = props.eye?.lat;
  const eyeLon = props.eye?.lon;
  useEffect(() => {
    const map = mapRef.current;
    const was = followFlag.current;
    followFlag.current = props.follow;
    if (!map || !props.follow || eyeLat === undefined || eyeLon === undefined) return;
    if (!was) {
      map.flyTo({ center: [eyeLon, eyeLat], zoom: Math.max(map.getZoom(), 6), speed: 1.8 });
    } else if (props.playing) {
      if (!map.isZooming()) map.setCenter([eyeLon, eyeLat]);
    } else {
      map.easeTo({ center: [eyeLon, eyeLat], duration: 380 });
    }
  }, [props.follow, eyeLat, eyeLon, props.playing]);

  // Follow-plume camera. Eye follow wins if both are somehow on.
  const plumeLat = props.plume?.pos?.lat;
  const plumeLon = props.plume?.pos?.lon;
  const plumeFollowFlag = useRef(false);
  useEffect(() => {
    const map = mapRef.current;
    const was = plumeFollowFlag.current;
    plumeFollowFlag.current = props.followPlume;
    if (!map || !props.followPlume || props.follow || plumeLat === undefined || plumeLon === undefined) return;
    if (!was) {
      map.flyTo({ center: [plumeLon, plumeLat], zoom: Math.max(map.getZoom(), 5), speed: 1.8 });
    } else if (props.plumePlaying) {
      if (!map.isZooming()) map.setCenter([plumeLon, plumeLat]);
    } else {
      map.easeTo({ center: [plumeLon, plumeLat], duration: 380 });
    }
  }, [props.followPlume, props.follow, plumeLat, plumeLon, props.plumePlaying]);

  // The wrapper owns the absolute positioning: MapLibre's unlayered CSS sets
  // `.maplibregl-map { position: relative }`, which beats Tailwind v4's layered
  // `absolute` utility and would collapse the map container to 0px tall.
  return (
    <div className="absolute inset-0">
      <div ref={containerRef} className="h-full w-full" />
    </div>
  );
}
