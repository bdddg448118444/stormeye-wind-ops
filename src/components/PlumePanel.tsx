import { useRef } from 'react';
import {
  AlertTriangle,
  Archive,
  ArrowUpFromLine,
  Cloud,
  Clock3,
  Crosshair,
  Download,
  FlaskConical,
  GitBranch,
  Layers,
  LocateFixed,
  MapPin,
  Navigation,
  Pause,
  Plane,
  Play,
  RotateCcw,
  Scale,
  SlidersHorizontal,
  Snowflake,
  Upload,
  Wind,
} from 'lucide-react';
import {
  IAAAP_SOURCE,
  IAAAP_TIME_ZONE,
  isMapLevelAbovePlume,
  plumeSteeringSummary,
  roundHourMs,
  STABILITY_LABEL,
  todaySourceHourMs,
  windUncertaintyKm,
  type PlumeDayPoint,
  type PlumeSource,
  type PlumeStats,
} from '../lib/plume';
import { PLUME_PHASE_LABEL, type ParticleMix, type PlumeModelParams, type PlumePhase } from '../lib/dispersion';
import type { TrackPoint } from '../lib/trajectory';
import { compass16, MS_TO_MPH, type SpeedUnit } from '../lib/wind';
import { fmtLatLon, fmtNum, fmtSpeed } from '../lib/format';
import { LEVEL_INFO, type LevelKey } from '../lib/grid';
import { AQ_CATEGORY_LABEL, AQ_NETWORK_LABEL, pm25ToAqi, type DownwindAqSummary } from '../lib/airQuality';
import type { AsosBiasSummary } from '../lib/asosWinds';
import { ENSEMBLE_STYLE, type EnsembleModelId, type EnsembleSpreadAt } from '../lib/ensemble';
import type { ReleaseMode, StabilityClass } from '../lib/plumePhysics';
import {
  PLUME_FALLOUT_COLORS,
  PLUME_MATERIAL_COLORS,
  PLUME_MATERIAL_IDS,
  PLUME_MATERIALS,
  plumeMaterial,
  type PlumeMaterialId,
} from '../lib/plumeMaterials';
import type { PlumeArchiveMeta } from '../lib/windCache';
import { Segmented, Slider, Stat, Toggle } from './ui';

export type PlumeGridState = 'idle' | 'loading' | 'ok' | 'error';

export interface AirAlertSummary {
  id: string;
  event: string;
  areaDesc: string;
  lat: number;
  lon: number;
  onsetMs: number | null;
  inIowa: boolean;
}

export interface PlumeObsReading {
  hour: number;
  /** `live` = current NEXRAD composite; `archive` = timestamped RainViewer frame. */
  source: 'live' | 'archive';
  hasEcho: boolean;
  fraction: number;
  shiftKm: number;
  shiftBearing: number;
}

/** Ground PM2.5 meters around the plume's live (NOW) centroid. */
export interface PlumeAqUi {
  /** AQ meters layer drawn on the map. */
  showAq: boolean;
  onShowAq: (v: boolean) => void;
  state: 'idle' | 'loading' | 'ok' | 'error';
  error?: string;
  /** Stations loaded across both networks. */
  stationCount: number;
  /** Summary around the NOW centroid, or null when the plume has no live position. */
  summary: DownwindAqSummary | null;
}

/** Observation-anchoring readout: what the radar/alert evidence did to the run. */
export interface PlumeObsUi {
  enabled: boolean;
  onToggle: (v: boolean) => void;
  readings: PlumeObsReading[];
  loading: boolean;
  /** False when no dispersion model exists for this release hour (wind gap). */
  ready: boolean;
  error: string | null;
  anchors: number;
  /** Anchors that actually moved the plume (the rest were at the cap). */
  applied: number;
  /** Distance between the model position and the anchored one at the current hour, km. */
  nowKm: number;
  nowBearing: number;
  notes: string[];
}

/** Live airport surface winds (IEM ASOS) compared with the GFS 10 m wind around the NOW centroid. */
export interface PlumeAsosUi {
  state: 'idle' | 'loading' | 'ok' | 'error';
  error?: string;
  /** Observation anchoring is on, so the bias feeds the anchored run. */
  enabled: boolean;
  /** IEM `<ST>_ASOS` networks requested. */
  networks: string[];
  /** Airports loaded across those networks. */
  loaded: number;
  summary: AsosBiasSummary | null;
  /** The surface correction is actually in the shown run. */
  applied: boolean;
}

/** Multi-model check: ECMWF IFS + CMC GEM centroid tracks beside the GFS plume. */
export interface PlumeEnsembleUi {
  show: boolean;
  onShow: (v: boolean) => void;
  state: 'idle' | 'loading' | 'ok' | 'error';
  error?: string;
  /** Members with a track (always starts with `gfs` once the plume runs). */
  models: EnsembleModelId[];
  /** Spread at the current scrubber hour, or null with fewer than two members. */
  spread: EnsembleSpreadAt | null;
}

/** 90-day local release-day archive + offline case file. */
export interface PlumeArchiveUi {
  /** Archive key of the current release date. */
  key: string;
  /** Stored archives, newest release date first. */
  list: PlumeArchiveMeta[];
  busy: boolean;
  /** The release is older than the live 7-day window. */
  pastWindow: boolean;
  /** Frozen observations (anchors + airport bias) replayed into the shown run. */
  replayingObs: number;
  onExport: () => void;
  onImport: (file: File) => void;
  onOpen: (meta: PlumeArchiveMeta) => void;
}

/** One row in the 5-material side-by-side comparison table when "ALL" is active. */
export interface PlumeCompareRow {
  id: PlumeMaterialId;
  short: string;
  color: string;
  confirmed: boolean;
  airborneKg: number;
  airbornePct: number;
  depositedPct: number;
  maxDepositionGm2: number;
}

export interface PlumeUiState {
  enabled: boolean;
  onToggle: (v: boolean) => void;
  hour: number;
  onHour: (v: number) => void;
  playing: boolean;
  onPlay: () => void;
  startMs: number;
  onStart: (ms: number) => void;
  onReset: () => void;
  source: PlumeSource;
  isDefaultSource: boolean;
  canUseLockedEye: boolean;
  onUseLockedEye: () => void;
  onResetSource: () => void;
  nowMs: number;
  elapsedNowH: number | null;
  /** The hour tracks the live clock instead of a pinned scrub position. */
  autoNow: boolean;
  onJumpNow: () => void;
  airAlerts: AirAlertSummary[];
  nwsReady: boolean;
  onTrackAirAlert: (a: AirAlertSummary) => void;
  unit: SpeedUnit;
  follow: boolean;
  onFollow: (v: boolean) => void;
  onCenter: () => void;
  pos: TrackPoint | null;
  state: string | null;
  distanceKm: number | null;
  bearing: number | null;
  /** Radius holding 90% of the airborne mass, km. */
  spreadKm: number | null;
  stats: PlumeStats | null;
  params: PlumeModelParams;
  onParams: (patch: Partial<PlumeModelParams>) => void;
  /** Overlay all 5 material filters together on the map. */
  compareAll: boolean;
  onCompareAll: (v: boolean) => void;
  /** Current-hour metrics for all 5 materials when `compareAll` is active. */
  compareRows: PlumeCompareRow[];
  showCloud: boolean;
  onShowCloud: (v: boolean) => void;
  showDeposit: boolean;
  onShowDeposit: (v: boolean) => void;
  daySeries: PlumeDayPoint[];
  gridState: PlumeGridState;
  gridDetail?: string;
  coverageH: number | null;
  inRange: boolean;
  extrapolated: boolean;
  /** Some plume mass left the wind grid during the run. */
  offGrid: boolean;
  /** First hour with under 1% of the airborne mass left aloft, or null. */
  depletedHour: number | null;
  /** The wind cube is the release-day archive, not the live GFS window. */
  archivedWind: boolean;
  archive: PlumeArchiveUi;
  obs: PlumeObsUi;
  asos: PlumeAsosUi;
  ensemble: PlumeEnsembleUi;
  aq: PlumeAqUi;
  /** Wind level the map is currently drawing. */
  mapLevel: LevelKey;
  onMapLevel: (lv: LevelKey) => void;
}

const PHASE_COLOR: Record<PlumePhase, string> = {
  'near-field': '#f97316',
  airborne: '#f472b6',
  'fine-tail': '#c084fc',
};

// Includes every quick-preset height (150 / 500 / 1000 m) so the detailed
// selector always shows the preset that is active.
const VENT_HEIGHTS = [15, 100, 150, 300, 500, 1000] as const;
const QUICK_CLOUD_PRESETS = [
  { id: 'blast', label: 'Blast', title: 'Auto Church (1969) open-detonation cloud (~450–550 m cap)' },
  { id: '150', label: '150m', title: 'Low suppressed cloud centered around 150 m (~500 ft)' },
  { id: '500', label: '500m', title: 'Higher cloud centered around 500 m (~1,640 ft)' },
  { id: '1000', label: '1000m', title: 'Lofted cloud centered around 1,000 m (~3,280 ft)' },
] as const;
const RELEASE_DURATIONS = [
  { value: 0, label: 'PUFF', title: 'Instantaneous release at the start time' },
  { value: 15, label: '15m', title: 'Mass leaves the source evenly over 15 minutes' },
  { value: 60, label: '60m', title: 'Mass leaves the source evenly over 60 minutes' },
] as const;

const STABILITY_COLOR: Record<StabilityClass, string> = {
  A: '#f97316',
  B: '#fb923c',
  C: '#fbbf24',
  D: '#94a3b8',
  E: '#38bdf8',
  F: '#818cf8',
};

const CONFIDENCE_STYLE: Record<EnsembleSpreadAt['confidence'], { label: string; cls: string }> = {
  high: { label: 'HIGH', cls: 'bg-emerald/15 text-emerald' },
  moderate: { label: 'MODERATE', cls: 'bg-amber/15 text-amber' },
  low: { label: 'LOW', cls: 'bg-[#ef4444]/20 text-[#f87171]' },
};

/** Breathing-zone concentration, ug/m3, readable from trace to near-source values. */
function ugM3(v: number): string {
  if (!Number.isFinite(v) || v <= 0) return '0';
  if (v >= 1000) return Math.round(v).toLocaleString();
  if (v >= 10) return v.toFixed(0);
  if (v >= 1) return v.toFixed(1);
  if (v >= 0.01) return v.toFixed(2);
  return '<0.01';
}

function ratioLabel(r: number): string {
  if (!Number.isFinite(r) || r <= 0) return '0×';
  if (r >= 100) return `${Math.round(r).toLocaleString()}×`;
  if (r >= 1) return `${r.toFixed(1)}×`;
  return `${r.toFixed(2)}×`;
}

/** Short release-profile readout, e.g. `Blast cap ~480 m (1,575 ft)`. */
function releaseHeadline(mode: ReleaseMode | null, capM: number | null): string | null {
  if (mode === null || capM === null || !Number.isFinite(capM)) return null;
  const ft = Math.round(capM * 3.28084).toLocaleString();
  const m = Math.round(capM).toLocaleString();
  if (mode === 'blast') return `Blast cap ~${m} m (${ft} ft)`;
  if (mode === 'fire') return `Fire plume top ~${m} m (${ft} ft)`;
  return `Vent top ~${m} m (${ft} ft)`;
}

const RELEASE_CAPTION: Record<ReleaseMode, string> = {
  blast:
    'Open detonation (~9,500 lb lead azide, ~3,800 lb TNT-eq): Church (1969) cloud-rise scaling 76·W^¼ m, damped by wind and stability and capped near the mixing lid. Mass split 25% near-ground stem, 35% mid-stem, 40% stabilised cap.',
  fire: 'Sustained fire (~20 MW): Briggs buoyant rise above the base height, softly capped by the mixing lid. Mass split 20 / 30 / 50% at 40 / 70 / 100% of the rise.',
  vent: 'Fixed vent: no hidden plume rise. Mass split 25 / 50 / 25% around the vent height (±10%).',
};

function StabilityBadge({ cls }: { cls: StabilityClass }) {
  const c = STABILITY_COLOR[cls];
  return (
    <span
      className="num rounded px-1.5 py-0.5 text-[9.5px] font-semibold tracking-wider"
      style={{ color: c, background: `${c}1f`, border: `1px solid ${c}55` }}
      title="Pasquill-Gifford stability at the plume centroid, from GFS 10 m wind, sunshine and cloud cover. It sets how fast the cloud spreads."
    >
      Class {cls} · {STABILITY_LABEL[cls]}
    </span>
  );
}

function LegendDot({ model }: { model: EnsembleModelId }) {
  const st = ENSEMBLE_STYLE[model];
  return (
    <span className="flex items-center gap-1 text-[10px] text-ink-2">
      <span className="inline-block h-2 w-2 rounded-full" style={{ background: st.color }} aria-hidden="true" />
      {model === 'gfs' ? 'GFS' : model === 'ecmwf' ? 'ECMWF' : 'GEM'}
    </span>
  );
}

function MultiModelCheck({ e, enabled }: { e: PlumeEnsembleUi; enabled: boolean }) {
  const sp = e.spread;
  const conf = sp ? CONFIDENCE_STYLE[sp.confidence] : null;
  return (
    <div className="rounded border border-line bg-white/[0.02] px-2 py-1.5">
      <div className="mb-1 flex items-center justify-between gap-1 text-[10px] tracking-wider text-ink-3 uppercase">
        <span className="flex items-center gap-1">
          <GitBranch size={11} /> Multi-model check (GFS · ECMWF · GEM)
        </span>
        {conf && (
          <span className={`shrink-0 rounded px-1.5 py-0.5 text-[9px] font-semibold tracking-wider ${conf.cls}`}>{conf.label}</span>
        )}
      </div>
      <Toggle label="Show ECMWF + GEM tracks" checked={e.show} onChange={e.onShow} />
      <div className="mt-1 flex items-center gap-3">
        <LegendDot model="gfs" />
        <LegendDot model="ecmwf" />
        <LegendDot model="gem" />
      </div>
      {!enabled ? (
        <p className="mt-1 text-[10px] text-ink-3">Turn the plume on to compare the three weather models.</p>
      ) : sp ? (
        <div className="mt-1 space-y-0.5">
          <div className="flex items-center justify-between gap-2 text-[10.5px]">
            <span className="text-ink-3">Spread at T+{sp.hour}h</span>
            <span className="num text-ink-0">
              ±{fmtNum(sp.meanSpreadKm, 0)} km · max {fmtNum(sp.maxSpreadKm, 0)} km apart
            </span>
          </div>
          <p className="text-[10px] leading-snug text-ink-3">
            {sp.positions.length} models flown at the GFS plume&apos;s median height. Agreement within ~25% of the{' '}
            {fmtNum(sp.driftKm, 0)} km drift is HIGH confidence; wide disagreement means the steering wind itself is uncertain.
            {e.models.length < 3 ? ' One model is missing, so this is a two-way check.' : ''}
          </p>
        </div>
      ) : (
        <p className="mt-1 text-[10px] text-ink-3">
          {e.state === 'loading'
            ? 'Loading ECMWF + GEM winds (86 points each)…'
            : e.state === 'error'
              ? `ECMWF / GEM unavailable: ${e.error ?? 'feed failed'}. GFS still runs.`
              : 'Waiting for the GFS plume run and a second model.'}
        </p>
      )}
    </div>
  );
}

function AirportWinds({ a, unit }: { a: PlumeAsosUi; unit: SpeedUnit }) {
  const sm = a.summary;
  return (
    <div className="mt-1.5 rounded border border-line bg-white/[0.02] px-2 py-1.5">
      <div className="mb-1 flex items-center justify-between gap-1 text-[10px] tracking-wider text-ink-3 uppercase">
        <span className="flex items-center gap-1">
          <Plane size={11} /> Airport winds (IEM ASOS)
        </span>
        <span className="num text-[9.5px] text-ink-2">
          {a.state === 'loading' ? 'loading…' : a.loaded ? `${a.loaded} loaded` : a.networks.length ? '' : 'no live position'}
        </span>
      </div>
      {a.state === 'error' && !a.loaded ? (
        <p className="text-[10px] text-[#f87171]">Airport winds unavailable: {a.error ?? 'feed failed'}</p>
      ) : !a.networks.length ? (
        <p className="text-[10px] text-ink-3">Needs a live (NOW) plume position inside the 7-day window.</p>
      ) : !sm || sm.stationCount === 0 ? (
        <p className="text-[10px] text-ink-3">
          {a.state === 'loading' ? 'Fetching METARs…' : 'No reporting airports within 180 km of the NOW centroid.'}
        </p>
      ) : (
        <div className="space-y-0.5">
          <p className="num text-[10.5px] leading-snug text-ink-1">
            {sm.stationCount} airport{sm.stationCount === 1 ? '' : 's'} within 180 km · obs {fmtSpeed(sm.obsSpeedMph, unit)}{' '}
            {compass16(sm.obsFromDeg)} vs GFS {fmtSpeed(sm.modelSpeedMph, unit)} {compass16(sm.modelFromDeg)} · bias{' '}
            {fmtSpeed(sm.biasMph, unit)}
            {sm.capped ? ' (capped)' : ''}
          </p>
          <p className="num text-[10px] text-ink-3">
            Nearest:{' '}
            {sm.samples
              .map((x) => `${x.station} ${fmtNum(x.distKm, 0)} km · ${fmtSpeed(x.obsSpeedMph, unit)} ${compass16(x.obsFromDeg)}`)
              .join(' · ')}
          </p>
          <p className="text-[10px] leading-snug text-ink-3">
            {a.applied
              ? 'Applied to the anchored run as a surface-layer wind nudge (full below 50 m, none above 800 m, fading outside the last 6 h).'
              : !a.enabled
                ? 'Turn on anchoring to apply this surface correction.'
                : 'Needs at least 2 airports before the correction is applied.'}
          </p>
        </div>
      )}
    </div>
  );
}

const SOURCE_TZ = IAAAP_TIME_ZONE;
const SOURCE_TZ_PARTS = new Intl.DateTimeFormat('en-US', {
  timeZone: SOURCE_TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

function sourceParts(ms: number) {
  const parts = SOURCE_TZ_PARTS.formatToParts(new Date(ms));
  const get = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === type)?.value);
  return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour'), minute: get('minute'), second: get('second') };
}

function localInput(ms: number): string {
  const p = sourceParts(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
}

/** Parse a wall-clock value in the source timezone, not the viewer's. */
function parseLocalInput(value: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (!m) return Date.parse(value);
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const p = sourceParts(guess);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return guess - (asUtc - guess);
}

function releaseLabel(ms: number): string {
  return new Date(ms).toLocaleString([], {
    timeZone: SOURCE_TZ,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  });
}

function shortDayLabel(ms: number): string {
  return new Date(ms).toLocaleDateString([], { timeZone: SOURCE_TZ, weekday: 'short' });
}

function dayLabel(h: number): string {
  return h >= 24 ? `D${Math.round(h / 24)}` : `+${h}h`;
}

function kg(x: number): string {
  if (!Number.isFinite(x)) return '—';
  if (x >= 100) return Math.round(x).toLocaleString();
  if (x >= 1) return x.toFixed(1);
  return x.toFixed(3);
}

/** Peak cell load in mg/m² from g/m². */
function mgM2(gm2: number): string {
  const mg = gm2 * 1000;
  if (!Number.isFinite(mg)) return '—';
  if (mg >= 100) return Math.round(mg).toLocaleString();
  if (mg >= 1) return mg.toFixed(1);
  return mg.toFixed(3);
}

/** `240 m (790 ft)`; thousands get a separator. */
function altLabel(m: number): string {
  if (!Number.isFinite(m)) return '—';
  const mm = Math.max(0, m);
  const ft = Math.round((mm * 3.28084) / 10) * 10;
  return `${Math.round(mm).toLocaleString()} m (${ft.toLocaleString()} ft)`;
}

/** Split height into main metres number + compact secondary unit for 2-column stat tiles. */
function altStat(m: number | null): { value: string; unit?: string } {
  if (m === null || !Number.isFinite(m)) return { value: '—' };
  const mm = Math.max(0, m);
  const ft = Math.round((mm * 3.28084) / 10) * 10;
  return { value: Math.round(mm).toLocaleString(), unit: `m · ${ft.toLocaleString()} ft` };
}

function PlumeAltitude({
  stats,
  mapLevel,
  onMapLevel,
}: {
  stats: PlumeStats;
  mapLevel: LevelKey;
  onMapLevel: (lv: LevelKey) => void;
}) {
  if (!(stats.airborneKg > 0)) {
    return (
      <div className="rounded border border-line bg-white/[0.02] px-2 py-1.5 text-[10px] text-ink-3">
        Plume altitude: nothing left aloft at this hour.
      </div>
    );
  }
  const steer = plumeSteeringSummary(stats.p90AltM, stats.medianAltM);
  const above = isMapLevelAbovePlume(mapLevel, stats.p90AltM);
  const lidBelowCeiling = stats.blhM !== null && stats.p90AltM > stats.blhM * 1.05;
  return (
    <div className="rounded border border-line bg-white/[0.02] px-2 py-1.5">
      <div className="mb-1 flex items-center justify-between gap-1 text-[10px] tracking-wider text-ink-3 uppercase">
        <span className="flex items-center gap-1">
          <ArrowUpFromLine size={11} /> Plume altitude
        </span>
        <span className="num text-[9.5px] text-cyan">Steered by {steer.label}</span>
      </div>
      <div className="mb-1.5 flex items-center justify-between gap-2 text-[10px] text-ink-3">
        <span>Stability</span>
        <StabilityBadge cls={stats.stability} />
      </div>
      <div className="grid grid-cols-2 gap-2">
        <Stat label="Median height" {...altStat(stats.medianAltM)} accent={MATERIAL_COLOR[stats.material]} />
        <Stat
          label="P10–P90 band"
          value={`${Math.round(stats.p10AltM).toLocaleString()}–${Math.round(stats.p90AltM).toLocaleString()}`}
          unit="m"
        />
        <Stat label="Ceiling (P90)" {...altStat(stats.p90AltM)} />
        <Stat label="Mixing lid H" {...altStat(stats.blhM)} />
      </div>
      <p className="mt-1 text-[10px] leading-snug text-ink-3">
        Mass-weighted heights above ground: 80% of the airborne mass sits inside the P10–P90 band.
        {lidBelowCeiling
          ? ' The top of it is above the mixing lid, in the residual layer, decoupled from the ground.'
          : ''}
      </p>
      {above && (
        <div className="mt-1.5 rounded border border-amber/40 bg-amber/10 px-2 py-1.5 text-[10.5px] leading-snug text-amber">
          <div className="flex items-start gap-1.5">
            <Wind size={12} className="mt-0.5 shrink-0" />
            <span>
              The map is showing <b>{LEVEL_INFO[mapLevel].label}</b> winds, thousands of feet above the plume (median{' '}
              {altLabel(stats.medianAltM)}, ceiling {altLabel(stats.p90AltM)}). Those upper winds are NOT pushing it.
            </span>
          </div>
          <button
            type="button"
            className="mt-1.5 w-full rounded border border-amber/50 bg-amber/15 px-1.5 py-1 text-[10px] font-semibold tracking-wider text-amber hover:bg-amber/25"
            onClick={() => onMapLevel(steer.recommendedLevel)}
            title={`${LEVEL_INFO[steer.recommendedLevel].label} — ${LEVEL_INFO[steer.recommendedLevel].desc}`}
          >
            Switch map to {LEVEL_INFO[steer.recommendedLevel].short}
          </button>
        </div>
      )}
    </div>
  );
}

function ugLabel(v: number | null | undefined): string {
  return typeof v === 'number' && Number.isFinite(v) ? `${v.toFixed(1)} µg/m³` : '—';
}

function DownwindAq({ aq, enabled }: { aq: PlumeAqUi; enabled: boolean }) {
  const sm = aq.summary;
  const peak = sm?.peak ?? null;
  const bg = sm?.backgroundMedian ?? null;
  const bgAqi = bg !== null ? pm25ToAqi(bg) : null;
  return (
    <div>
      <div className="mb-1 flex items-center justify-between gap-1 text-[10px] tracking-wider text-ink-3 uppercase">
        <span className="flex items-center gap-1">
          <Cloud size={11} /> Downwind AQ meters
        </span>
        <button
          type="button"
          role="switch"
          aria-checked={aq.showAq}
          className={`rounded border px-1.5 py-0.5 text-[9.5px] ${
            aq.showAq ? 'border-cyan/60 bg-cyan/10 text-cyan' : 'border-line text-ink-2 hover:border-cyan hover:text-cyan'
          }`}
          onClick={() => aq.onShowAq(!aq.showAq)}
          title="Show / hide the PM2.5 meters layer on the map (A)"
        >
          {aq.showAq ? 'HIDE ON MAP' : 'SHOW ON MAP'}
        </button>
      </div>
      {!enabled ? (
        <p className="text-[10px] text-ink-3">Turn the plume on to compare it with ground PM2.5 meters.</p>
      ) : aq.state === 'error' && !aq.stationCount ? (
        <p className="text-[10px] text-[#f87171]">AQ meters unavailable: {aq.error ?? 'feed failed'}</p>
      ) : !aq.stationCount ? (
        <p className="text-[10px] text-ink-3">
          {aq.state === 'loading' ? 'Loading EPA AirNow + Clarity PM2.5…' : 'No AQ meter data yet.'}
        </p>
      ) : !sm ? (
        <p className="text-[10px] text-ink-3">
          The plume has no live position right now (release outside the 7-day window), so there is nothing to compare.
        </p>
      ) : (
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2 text-[10.5px]">
            <span className="text-ink-3">
              {sm.nearby.length} meter{sm.nearby.length === 1 ? '' : 's'} within {fmtNum(sm.radiusKm, 0)} km of the NOW
              centroid
            </span>
            <span
              className={`shrink-0 rounded px-1.5 py-0.5 text-[9px] font-semibold tracking-wider uppercase ${
                sm.elevated
                  ? 'bg-[#ef4444]/20 text-[#f87171]'
                  : sm.nearby.length
                    ? 'bg-emerald/15 text-emerald'
                    : 'bg-white/10 text-ink-2'
              }`}
            >
              {sm.elevated ? 'PM2.5 SPIKE' : sm.nearby.length ? 'NORMAL' : 'NO METERS'}
            </span>
          </div>
          {peak && (
            <div className="flex items-center justify-between gap-2 rounded border border-line bg-white/[0.02] px-1.5 py-1 text-[10.5px]">
              <span className="min-w-0">
                <span className="block truncate text-ink-0">{peak.station.name}</span>
                <span className="block truncate text-[9.5px] text-ink-3">
                  {AQ_NETWORK_LABEL[peak.station.network]} · {fmtNum(peak.distanceKm, 0)} km away ·{' '}
                  <span style={{ color: peak.station.color }}>{AQ_CATEGORY_LABEL[peak.station.category]}</span>
                </span>
              </span>
              <span className="shrink-0 text-right">
                <span className="num block font-semibold" style={{ color: peak.station.color }}>
                  AQI {peak.station.aqi}
                </span>
                <span className="num block text-[9.5px] text-ink-2">peak {ugLabel(peak.station.pm25)}</span>
              </span>
            </div>
          )}
          <div className="flex items-center justify-between gap-2 text-[10px] text-ink-3">
            <span>
              Background {fmtNum(sm.radiusKm, 0)}–{fmtNum(sm.radiusKm * 3, 0)} km ({sm.backgroundCount} meters)
            </span>
            <span className="num shrink-0" style={bgAqi ? { color: bgAqi.color } : undefined}>
              {bg === null ? '—' : `median ${ugLabel(bg)}`}
            </span>
          </div>
          <p className="text-[10px] leading-snug text-ink-3">
            Spike = peak ≥ {fmtNum(sm.thresholdUgM3, 0)} µg/m³ (25 µg/m³ or twice the background, whichever is higher).
            PM2.5 meters count all fine particles (smoke, dust, haze), not lead specifically: a spike is a clue worth a
            look, not proof of the plume, and a normal reading does not rule out trace lead.
          </p>
        </div>
      )}
    </div>
  );
}

const MATERIAL_COLOR = PLUME_MATERIAL_COLORS;

const MATERIAL_TITLE: Record<PlumeMaterialId, string> = {
  pb: 'Lead (confirmed): 11,340 kg/m³ particles, ~3,066 kg inventory',
  du: 'Depleted uranium dust (hypothetical): 19,100 kg/m³ — settles faster, tighter footprint',
  metals: 'Heavy metals Ba/Sb/Be/Hg (hypothetical): 5,500 kg/m³ — travels farther before dropping out',
  energetics: 'RDX/HMX/TNT residue + soot (hypothetical): 1,650 kg/m³ — stays aloft much longer',
  gas: 'Detonation gas / NOx (hypothetical): no gravity settling, strong rain/snow washout',
};

/** One-click material / particulate filter (or ALL 5 overlaid together). */
function MaterialFilter({
  value,
  compareAll,
  rows,
  onChange,
  onCompareAll,
}: {
  value: PlumeMaterialId;
  compareAll: boolean;
  rows: PlumeCompareRow[];
  onChange: (v: PlumeMaterialId) => void;
  onCompareAll: (v: boolean) => void;
}) {
  const mat = plumeMaterial(value);
  const c = compareAll ? '#00f0ff' : MATERIAL_COLOR[mat.id];
  const hypothetical = mat.status !== 'confirmed';
  return (
    <div className="rounded border px-2 py-1.5" style={{ borderColor: `${c}55`, background: `${c}0d` }}>
      <div className="mb-1 flex items-center justify-between gap-1 text-[10px] tracking-wider text-ink-3 uppercase">
        <span className="flex items-center gap-1">
          <FlaskConical size={11} /> Material / particulate filter
        </span>
        <span
          className={`shrink-0 rounded px-1.5 py-0.5 text-[9px] font-semibold tracking-wider ${
            compareAll
              ? 'bg-cyan/15 text-cyan'
              : hypothetical
                ? 'bg-amber/15 text-amber'
                : 'bg-emerald/15 text-emerald'
          }`}
        >
          {compareAll ? 'ALL 5 OVERLAID' : hypothetical ? 'HYPOTHETICAL LEGACY SCREEN' : 'CONFIRMED'}
        </span>
      </div>
      <div className="flex flex-wrap gap-1" role="radiogroup" aria-label="Plume material filter">
        {PLUME_MATERIAL_IDS.map((id) => {
          const m = PLUME_MATERIALS[id];
          const on = !compareAll && id === mat.id;
          const col = MATERIAL_COLOR[id];
          return (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={on}
              title={MATERIAL_TITLE[id]}
              onClick={() => {
                onCompareAll(false);
                onChange(id);
              }}
              className="num rounded-full border px-2 py-0.5 text-[10px] font-semibold tracking-wide transition-colors"
              style={
                on
                  ? { color: '#0b111c', background: col, borderColor: col }
                  : { color: col, background: 'transparent', borderColor: `${col}66` }
              }
            >
              {m.short}
            </button>
          );
        })}
        <button
          type="button"
          role="radio"
          aria-checked={compareAll}
          title="Map all 5 filters together: DU green on top of Pb pink, Metals blue, RDX orange & Gas violet"
          onClick={() => onCompareAll(true)}
          className="num rounded-full border px-2 py-0.5 text-[10px] font-semibold tracking-wide transition-colors"
          style={
            compareAll
              ? { color: '#031015', background: '#00f0ff', borderColor: '#00f0ff' }
              : { color: '#00f0ff', background: 'transparent', borderColor: 'rgba(0, 240, 255, 0.55)' }
          }
        >
          All
        </button>
      </div>
      {compareAll ? (
        <div className="mt-1.5 space-y-1">
          <p className="text-[10px] leading-snug text-ink-3">
            All 5 mapped together (heaviest <span style={{ color: MATERIAL_COLOR.du }}>DU</span> on top, lightest{' '}
            <span style={{ color: MATERIAL_COLOR.gas }}>Gas</span> underneath). Only{' '}
            <span style={{ color: MATERIAL_COLOR.pb }}>Pb</span> is confirmed; the other 4 are hypothetical legacy screens.
            Brightness is the share of each material&apos;s own release per cell, on one shared scale.
          </p>
          {rows.length > 0 && (
            <table className="w-full text-[9.5px]">
              <thead>
                <tr className="text-left text-ink-3">
                  <th className="py-0.5 font-normal">Filter</th>
                  <th className="py-0.5 text-right font-normal">Aloft</th>
                  <th className="py-0.5 text-right font-normal">Fallout</th>
                  <th className="py-0.5 text-right font-normal">Peak</th>
                </tr>
              </thead>
              <tbody className="num">
                {rows.map((r) => (
                  <tr
                    key={r.id}
                    className="cursor-pointer border-t border-line/40 hover:bg-white/[0.04]"
                    onClick={() => {
                      onCompareAll(false);
                      onChange(r.id);
                    }}
                    title={`Click to inspect ${r.short} alone`}
                  >
                    <td className="py-0.5 font-medium" style={{ color: r.color }}>
                      <span
                        className="mr-1 inline-block h-1.5 w-1.5 rounded-full align-middle"
                        style={{ background: r.color }}
                      />
                      {r.short}
                      {r.confirmed ? '' : '*'}
                    </td>
                    <td className="py-0.5 text-right text-ink-1">{fmtNum(r.airbornePct, 0)}%</td>
                    <td className="py-0.5 text-right text-ink-2">{fmtNum(r.depositedPct, 0)}%</td>
                    <td className="py-0.5 text-right text-ink-2">{mgM2(r.maxDepositionGm2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p className="text-[9px] text-ink-3">* Hypothetical screen · Peak in mg/m² · Click any row to isolate.</p>
        </div>
      ) : (
        <div className="mt-1 space-y-1">
          <div className="flex items-center gap-3 text-[9.5px] text-ink-2">
            <span className="flex items-center gap-1">
              <span className="inline-block h-2 w-2 rounded-xs" style={{ background: c }} />
              Airborne cloud
            </span>
            <span className="flex items-center gap-1">
              <span className="inline-block h-2 w-2 rounded-xs" style={{ background: PLUME_FALLOUT_COLORS[mat.id] }} />
              {mat.id === 'gas' ? 'Storm washout' : 'Ground fallout'}
            </span>
          </div>
          <p className="text-[10px] leading-snug text-ink-3">
            <span className="font-medium text-ink-1">{mat.name}</span> ·{' '}
            {mat.densityKgM3 > 0 ? `${mat.densityKgM3.toLocaleString()} kg/m³` : 'no settling'} ·{' '}
            {Math.round(mat.defaultMassKg).toLocaleString()} kg basis. {mat.note}
          </p>
        </div>
      )}
    </div>
  );
}

function daysLeft(expiresAt: number, nowMs: number): number {
  return Math.max(0, Math.ceil((expiresAt - nowMs) / 86_400_000));
}

/** Archive badge, export / import buttons and the list of local release-day archives. */
function ArchiveStrip({ a, archivedWind, nowMs }: { a: PlumeArchiveUi; archivedWind: boolean; nowMs: number }) {
  const fileRef = useRef<HTMLInputElement>(null);
  const current = a.list.find((m) => m.key === a.key) ?? null;
  return (
    <div className="rounded border border-line bg-white/[0.02] px-2 py-1.5">
      <div className="mb-1 flex items-center justify-between gap-1 text-[10px] tracking-wider text-ink-3 uppercase">
        <span className="flex items-center gap-1">
          <Archive size={11} /> History archive
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            className="flex items-center gap-0.5 rounded border border-line px-1.5 py-0.5 text-[9.5px] text-ink-1 hover:border-cyan hover:text-cyan disabled:opacity-40"
            onClick={a.onExport}
            disabled={a.busy || !current}
            title="Download this release's archived wind cube + frozen observations as a .json case file (keeps it forever, on any machine)"
          >
            <Download size={9} /> EXPORT CASE
          </button>
          <button
            type="button"
            className="flex items-center gap-0.5 rounded border border-line px-1.5 py-0.5 text-[9.5px] text-ink-1 hover:border-cyan hover:text-cyan disabled:opacity-40"
            onClick={() => fileRef.current?.click()}
            disabled={a.busy}
            title="Load a saved stormeye-case-*.json into the 90-day archive and replay it"
          >
            <Upload size={9} /> IMPORT CASE
          </button>
          <input
            ref={fileRef}
            type="file"
            accept=".json,application/json"
            className="hidden"
            aria-label="Import case file"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f) a.onImport(f);
            }}
          />
        </div>
      </div>
      {(archivedWind || a.pastWindow) && (
        <div className="mb-1 flex items-center gap-1.5">
          <span className="rounded bg-[#c084fc]/20 px-1.5 py-0.5 text-[9px] font-semibold tracking-wider text-[#d8b4fe]">
            ARCHIVED HISTORY (90d local)
          </span>
          {a.replayingObs > 0 && (
            <span className="num text-[9.5px] text-emerald">{a.replayingObs} frozen obs replayed</span>
          )}
        </div>
      )}
      <p className="text-[10px] leading-snug text-ink-3">
        {current
          ? `This release day is archived locally for ${daysLeft(current.expiresAt, nowMs)} more days${
              current.hasObs
                ? ` with ${current.anchorCount} frozen anchor${current.anchorCount === 1 ? '' : 's'}${current.hasAsosBias ? ' + airport bias' : ''}`
                : ''
            }. Export a case file to keep it permanently.`
          : a.pastWindow
            ? 'No local archive for this release date. Import a saved case file to replay it.'
            : 'The wind cube for this release day is archived automatically while it is inside the live 7-day window.'}
      </p>
      {a.list.length > 0 && (
        <div className="mt-1 flex flex-wrap gap-1">
          {a.list.slice(0, 6).map((m) => (
            <button
              key={m.key}
              type="button"
              className={`num rounded border px-1.5 py-0.5 text-[9.5px] ${
                m.key === a.key ? 'border-cyan/60 bg-cyan/10 text-cyan' : 'border-line text-ink-2 hover:border-cyan hover:text-cyan'
              } ${m.expired ? 'opacity-40' : ''}`}
              onClick={() => a.onOpen(m)}
              disabled={m.expired || a.busy}
              title={`Open the ${m.date} archive${m.hasObs ? ' (observations frozen)' : ''}${m.expired ? ' — expired' : ` · ${daysLeft(m.expiresAt, nowMs)} days left`}`}
            >
              {m.date}
              {m.hasObs ? ' ●' : ''}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function MassBar({ stats }: { stats: PlumeStats }) {
  const total = Math.max(1e-9, stats.totalLeadKg);
  const air = (stats.airborneKg / total) * 100;
  const dep = (stats.depositedKg / total) * 100;
  const airColor = MATERIAL_COLOR[stats.material];
  const depColor = PLUME_FALLOUT_COLORS[stats.material];
  return (
    <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-white/5" aria-hidden>
      <span style={{ width: `${air}%`, background: airColor }} />
      <span style={{ width: `${dep}%`, background: depColor }} />
    </div>
  );
}

export default function PlumePanel(p: PlumeUiState) {
  const status =
    p.gridState === 'loading'
      ? 'loading wind grid'
      : p.gridState === 'error'
        ? `error — ${p.gridDetail ?? 'feed unavailable'}`
        : p.gridState === 'ok'
          ? p.archivedWind
            ? 'archived GFS wind'
            : p.gridDetail?.includes('MET')
              ? (p.gridDetail ?? 'MET Norway backup')
              : 'GFS ready'
          : 'off';
  const s = p.stats;
  const releaseMode = p.params.releaseMode ?? null;
  const releaseHead = s ? releaseHeadline(s.releaseMode, s.releaseCapM) : null;
  const iaAirAlerts = p.airAlerts.filter((a) => a.inIowa);
  const currentTimeMs = p.startMs + p.hour * 3_600_000;

  return (
    <section className="space-y-3 rounded-lg border border-line bg-surface/60 p-3" aria-label="Iowa plume dispersion">
      <div className="flex items-start justify-between gap-2">
        <div>
          <div className="deck-label mb-0">
            <Cloud size={13} /> Iowa / Plume drift tracker
          </div>
          <p className="mt-1 text-[11px] leading-relaxed text-ink-3">
            7-day wind-driven aerosol drift + fallout awareness model (public GFS winds, no local sensors).
          </p>
        </div>
        <Toggle label="" checked={p.enabled} onChange={p.onToggle} />
      </div>

      {p.enabled && s && (
        <div
          className="flex items-center justify-between gap-2 rounded border px-2 py-1.5"
          style={{ borderColor: `${PHASE_COLOR[s.phase]}66`, background: `${PHASE_COLOR[s.phase]}14` }}
        >
          <span className="text-[10px] font-semibold tracking-[0.14em]" style={{ color: PHASE_COLOR[s.phase] }}>
            {PLUME_PHASE_LABEL[s.phase]}
          </span>
          <span className="num text-[10px] text-ink-2">T+{p.hour}h</span>
        </div>
      )}

      <MaterialFilter
        value={plumeMaterial(p.params.material).id}
        compareAll={p.compareAll}
        rows={p.compareRows}
        onChange={(v) => p.onParams({ material: v })}
        onCompareAll={p.onCompareAll}
      />

      {/* Quick cloud height selector right at the top so 500m / 1000m comparisons are one click */}
      <div className="rounded border border-line bg-white/[0.02] px-2 py-1.5">
        <div className="mb-1 flex items-center justify-between gap-1 text-[10px] tracking-wider text-ink-3 uppercase">
          <span className="flex items-center gap-1">
            <ArrowUpFromLine size={11} /> Cloud height
          </span>
          <span className="num text-[9.5px] text-ink-2">
            {releaseMode === 'blast'
              ? s?.releaseCapM
                ? `cap ~${Math.round(s.releaseCapM)}m`
                : 'auto blast'
              : releaseMode === 'fire'
                ? `fire ${p.params.releaseHeightM}m`
                : `${p.params.releaseHeightM}m vent`}
          </span>
        </div>
        <div className="flex flex-wrap gap-1" role="radiogroup" aria-label="Quick plume cloud height">
          {QUICK_CLOUD_PRESETS.map((pr) => {
            const active =
              pr.id === 'blast'
                ? releaseMode === 'blast'
                : releaseMode === 'vent' && p.params.releaseHeightM === Number(pr.id);
            return (
              <button
                key={pr.id}
                type="button"
                role="radio"
                aria-checked={active}
                title={pr.title}
                onClick={() =>
                  pr.id === 'blast'
                    ? p.onParams({ releaseMode: 'blast' })
                    : p.onParams({ releaseMode: 'vent', releaseHeightM: Number(pr.id) })
                }
                className={`num rounded-full border px-2 py-0.5 text-[10px] font-semibold tracking-wide transition-colors ${
                  active
                    ? 'border-cyan bg-cyan text-[#031015]'
                    : 'border-line text-ink-2 hover:border-cyan hover:text-cyan'
                }`}
              >
                {pr.label}
              </button>
            );
          })}
        </div>
      </div>

      {p.enabled && p.gridState === 'ok' && !p.inRange && (
        <p className="rounded border border-amber/40 bg-amber/10 px-2 py-1.5 text-[11px] leading-relaxed text-amber">
          Release time is outside the downloaded wind window. Press Today 9 AM CT or Now to pick a time inside the forecast.
        </p>
      )}

      {/* Active NWS Iowa Air Quality / Pollution Alerts stay pinned near the top when firing */}
      {iaAirAlerts.length > 0 && (
        <div className="rounded border border-[#e879f9]/40 bg-[#e879f9]/10 px-2 py-1.5">
          <div className="flex items-center justify-between gap-1 text-[10px] tracking-wider text-ink-1 uppercase">
            <span className="flex items-center gap-1">
              <AlertTriangle size={11} className="text-[#e879f9]" />
              Iowa air / hazmat watch
            </span>
            <span className="num text-[9.5px] text-[#e879f9]">{iaAirAlerts.length} active</span>
          </div>
          <ul className="mt-1.5 space-y-1">
            {iaAirAlerts.slice(0, 3).map((a) => (
              <li key={a.id} className="flex items-center justify-between gap-1.5 rounded border border-[#e879f9]/40 bg-[#e879f9]/10 px-1.5 py-1">
                <div className="min-w-0">
                  <div className="truncate text-[11px] font-medium text-ink-0">{a.event}</div>
                  <div className="truncate text-[10px] text-ink-2">{a.areaDesc}</div>
                </div>
                <button
                  type="button"
                  className="btn-chip shrink-0"
                  onClick={() => p.onTrackAirAlert(a)}
                  title="Track 7-day wind drift from this alert area"
                >
                  TRACK 7D
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="rounded border border-line bg-white/[0.02] px-2 py-1.5">
        <div className="mb-1 flex items-center justify-between gap-1 text-[10px] tracking-wider text-ink-3 uppercase">
          <span className="flex items-center gap-1">
            <MapPin size={11} /> Plume source
          </span>
          <div className="flex items-center gap-1">
            {p.canUseLockedEye && (
              <button
                type="button"
                className="rounded border border-line px-1.5 py-0.5 text-[9.5px] text-cyan hover:border-cyan"
                onClick={p.onUseLockedEye}
                title="Move the 7-day plume origin to your locked map pin"
              >
                <Crosshair size={9} className="mr-0.5 inline" />
                Use locked eye
              </button>
            )}
            {!p.isDefaultSource && (
              <button
                type="button"
                className="rounded border border-line px-1.5 py-0.5 text-[9.5px] text-ink-2 hover:border-cyan hover:text-cyan"
                onClick={p.onResetSource}
                title={`Reset source back to ${IAAAP_SOURCE.label}`}
              >
                IAAAP IA
              </button>
            )}
          </div>
        </div>
        <div className="truncate text-[11px] font-medium text-ink-0">{p.source.label}</div>
        <div className="num text-[10px] text-ink-3">{fmtLatLon(p.source.lat, p.source.lon)}</div>
      </div>

      <div className="rounded border border-line bg-white/[0.02] px-2 py-1.5">
        <div className="mb-1 flex items-center justify-between gap-1 text-[10px] tracking-wider text-ink-3 uppercase">
          <span className="flex items-center gap-1">
            <Clock3 size={11} /> Release (Iowa CT)
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              className="rounded border border-line px-1.5 py-0.5 text-[9.5px] text-ink-1 hover:border-cyan hover:text-cyan"
              onClick={() => p.onStart(todaySourceHourMs(9))}
              title="Set release to today at 9:00 AM Iowa (Central) time"
            >
              Today 9 AM CT
            </button>
            <button
              type="button"
              className="rounded border border-line px-1.5 py-0.5 text-[9.5px] text-ink-1 hover:border-cyan hover:text-cyan"
              onClick={() => p.onStart(roundHourMs())}
              title="Set release to the current hour"
            >
              Now
            </button>
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          <input
            type="datetime-local"
            className="min-w-0 flex-1 rounded border border-line bg-surface px-1.5 py-1 text-[11px] text-ink-0 outline-none focus:border-cyan"
            value={localInput(p.startMs)}
            onChange={(e) => {
              const ms = parseLocalInput(e.target.value);
              if (Number.isFinite(ms)) p.onStart(ms);
            }}
            aria-label="Plume release time"
          />
          <button
            type="button"
            className="rounded border border-line px-1.5 py-1 text-[10px] text-ink-2 hover:border-cyan hover:text-cyan"
            onClick={p.onReset}
            title="Reset to default 9:00 AM CT release time"
            aria-label="Reset release time"
          >
            <RotateCcw size={12} />
          </button>
        </div>
        <div className="mt-1 text-[10px] text-ink-3">{releaseLabel(p.startMs)}</div>
      </div>

      <div>
        <Slider
          label="Dispersion time"
          min={0}
          max={168}
          step={1}
          value={p.hour}
          onChange={p.onHour}
          display={`+${p.hour}h`}
        />
        <div className="flex items-center justify-between gap-2">
          <div className="num text-[10.5px] text-cyan">{releaseLabel(currentTimeMs)}</div>
          <span
            className={`rounded px-1.5 py-0.5 text-[9px] font-semibold tracking-wider uppercase ${
              p.elapsedNowH === null && p.archive.pastWindow
                ? 'bg-[#c084fc]/20 text-[#d8b4fe]'
                : p.elapsedNowH !== null && Math.abs(p.hour - p.elapsedNowH) <= 0.5
                ? 'bg-emerald/20 text-emerald'
                : currentTimeMs < p.nowMs
                  ? 'bg-white/10 text-ink-1'
                  : 'bg-[#f472b6]/15 text-[#f472b6]'
            }`}
          >
            {p.elapsedNowH === null && p.archive.pastWindow
              ? 'ARCHIVED HISTORY (90d local)'
              : p.autoNow
              ? 'LIVE'
              : p.elapsedNowH !== null && Math.abs(p.hour - p.elapsedNowH) <= 0.5
                ? 'NOW'
                : currentTimeMs < p.nowMs
                  ? 'HISTORY'
                  : 'FORECAST'}
          </span>
        </div>
        {p.elapsedNowH !== null && (
          <div className="mt-1 flex items-center justify-between gap-2 text-[10px] text-ink-3">
            <span>Elapsed since release: +{p.elapsedNowH}h</span>
            {!p.autoNow && (
            <button
              type="button"
              className="rounded border border-emerald/40 bg-emerald/10 px-1.5 py-0.5 text-[9.5px] font-medium text-emerald hover:bg-emerald/20"
              onClick={p.onJumpNow}
              title="Jump slider to the plume's estimated position right now"
            >
              JUMP TO NOW
            </button>
            )}
          </div>
        )}
        <div className="mt-0.5 flex items-center justify-between text-[10px] text-ink-3">
          <span>{status} · saved locally</span>
          <span>{p.coverageH === null ? 'coverage —' : `wind coverage +${p.coverageH}h`}</span>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-1.5">
        <button
          type="button"
          className="flex items-center justify-center gap-1 rounded border border-line bg-surface py-1.5 text-[11px] text-ink-1 hover:border-cyan hover:text-cyan"
          onClick={p.onPlay}
        >
          {p.playing ? <Pause size={12} /> : <Play size={12} />}
          {p.playing ? 'PAUSE' : 'PLAY'}
        </button>
        <button
          type="button"
          className="flex items-center justify-center gap-1 rounded border border-line bg-surface py-1.5 text-[11px] text-ink-1 hover:border-[#f472b6] hover:text-[#f472b6] disabled:opacity-40"
          onClick={p.onCenter}
          disabled={!p.pos}
        >
          <LocateFixed size={12} /> CENTER
        </button>
      </div>

      <Toggle label="Follow mass centroid" checked={p.follow} onChange={p.onFollow} />

      <div>
        <div className="mb-1 flex items-center gap-1 text-[10px] tracking-wider text-ink-3 uppercase">
          <Scale size={11} /> {s ? `${s.materialShort} mass balance` : 'Mass balance'}
          {s?.materialHypothetical && (
            <span className="ml-1 rounded bg-amber/15 px-1 py-px text-[8.5px] font-semibold tracking-wider text-amber normal-case">
              HYPOTHETICAL LEGACY SCREEN
            </span>
          )}
        </div>
        {s ? (
          <div className="space-y-1.5">
            <MassBar stats={s} />
            <div className="grid grid-cols-2 gap-2">
              <Stat label={`Total ${s.materialShort}`} value={kg(s.totalLeadKg)} unit="kg" />
              <Stat
                label="Airborne"
                value={kg(s.airborneKg)}
                unit={`kg · ${fmtNum(s.airbornePct, 0)}%`}
                accent={MATERIAL_COLOR[s.material]}
              />
              <Stat
                label="Ground fallout"
                value={kg(s.depositedKg)}
                unit={`kg · ${fmtNum(s.depositedPct, 0)}%`}
                accent={PLUME_FALLOUT_COLORS[s.material]}
              />
              <Stat label="Peak load" value={mgM2(s.maxDepositionGm2)} unit="mg/m²" accent="#ef4444" />
              <Stat label="P90 radius" value={fmtNum(s.p90Km, 0)} unit="km" />
              <Stat label="Wind error" value={`±${fmtNum(windUncertaintyKm(p.hour), 0)}`} unit="km" />
            </div>
            <p className="text-[10px] leading-snug text-ink-3">
              P90 is turbulent spread around the modelled wind. Wind error (~1 m/s forecast bias, 3.6 km per
              hour of drift) is separate: the true centroid may sit ±{fmtNum(windUncertaintyKm(p.hour), 0)} km
              from the one shown.
            </p>
            <div className="rounded border border-line bg-white/[0.02] px-2 py-1.5">
              <div className="grid grid-cols-2 gap-2">
                <Stat
                  label="Breathing zone (0–50 m)"
                  value={ugM3(s.breathingPeakUgM3)}
                  unit="µg/m³ peak"
                  accent={s.breathingBenchmarkRatio >= 1 ? '#ef4444' : '#10b981'}
                />
                <Stat
                  label={`vs ${s.benchmarkLabel}`}
                  value={ratioLabel(s.breathingBenchmarkRatio)}
                  unit={`of ${s.benchmarkUgM3} µg/m³`}
                  accent={s.breathingBenchmarkRatio >= 1 ? '#ef4444' : undefined}
                />
              </div>
              <p className="mt-1 text-[10px] leading-snug text-ink-3">
                {s.material === 'pb'
                  ? 'Screening only: the busiest 0.1° cell of modelled near-ground air at this hour, compared with the EPA lead NAAQS (0.15 µg/m³ as a 3-month average). An hourly model cell is not a 3-month measurement, so a ratio above 1× is a flag worth checking, not a violation or a health finding.'
                  : `Hypothetical screen only: ${Math.round(s.totalLeadKg).toLocaleString()} kg of ${s.materialShort} is an assumed basis, not a reported release. The busiest 0.1° near-ground cell at this hour is compared with the ${s.benchmarkLabel} (${s.benchmarkUgM3} µg/m³) only to show scale — it is not a measurement, a violation or a health finding.`}
              </p>
            </div>
            {s.wetDepositedKg > 0 && (
              <p className="text-[10px] text-ink-3">
                {kg(s.wetDepositedKg)} kg of the fallout was washed out by precipitation (wet deposition)
                {s.snowDepositedKg > 0 && (
                  <span className="text-[#bae6fd]">
                    {' '}
                    <Snowflake size={10} className="inline" /> incl. {kg(s.snowDepositedKg)} kg scavenged into snowpack — held until melt
                  </span>
                )}
                .
              </p>
            )}
            {s.retainedKg > 0 && (
              <p className="text-[10px] text-ink-3">{kg(s.retainedKg)} kg assumed retained on site (not airborne).</p>
            )}
            <PlumeAltitude stats={s} mapLevel={p.mapLevel} onMapLevel={p.onMapLevel} />
            <div className="grid grid-cols-1 gap-2">
              {p.pos && (
                <div className="flex items-center gap-1.5 rounded border border-line bg-white/[0.02] px-2 py-1 text-[11px] text-emerald">
                  <Navigation size={12} style={{ transform: `rotate(${p.pos.headingDeg}deg)` }} />
                  <span className="num">
                    Drifting {compass16(p.pos.headingDeg)} @ {fmtSpeed(p.pos.speedMs * MS_TO_MPH, p.unit)}
                  </span>
                </div>
              )}
              <Stat label="Over" value={p.state ?? '—'} />
              <Stat label="Centroid" value={p.pos ? fmtLatLon(p.pos.lat, p.pos.lon) : '—'} />
              <Stat
                label="From source"
                value={
                  p.distanceKm === null || p.bearing === null
                    ? '—'
                    : `${fmtNum(p.distanceKm, 0)} km ${compass16(p.bearing)} (${fmtNum(p.bearing, 0)}°)`
                }
              />
            </div>
          </div>
        ) : (
          <p className="text-[11px] text-ink-3">
            {p.enabled ? (p.gridState === 'loading' ? 'Running the particle model once the wind grid arrives…' : 'No model run yet.') : 'Turn the layer on to run the 7-day particle model.'}
          </p>
        )}
      </div>

      <div>
        <div className="mb-1 flex items-center gap-1 text-[10px] tracking-wider text-ink-3 uppercase">
          <Crosshair size={11} /> Observation check
        </div>
        <Toggle
          label="Anchor to radar + alerts"
          checked={p.obs.enabled}
          onChange={p.obs.onToggle}
        />
        <p className="mt-0.5 text-[10px] leading-snug text-ink-3">
          Restarts the run at each observation: radar echo centroid around the plume (live NEXRAD for
          now, timestamped RainViewer frames for the last ~2 h; half weight, 50 km cap shared by all
          radar readings) and NWS air-quality / hazmat alert onsets since release matched within 400 km
          (35%, 120 km cap shared). The plume is moved to where it was seen and the wind carries it on
          from there, capped at 150 km total.
        </p>
        {p.obs.enabled && (
          <div className="mt-1.5 space-y-0.5">
            {p.obs.error ? (
              <p className="text-[10px] text-[#f87171]">Radar tiles unavailable: {p.obs.error}</p>
            ) : p.obs.readings.length === 0 ? (
              <p className="text-[10px] text-ink-3">
                {p.obs.loading
                  ? 'Sampling radar echo…'
                  : p.obs.ready
                    ? 'Needs at least one hour since release (past hours only with a matching radar frame).'
                    : 'No wind grid for this release hour, so nothing to check against.'}
              </p>
            ) : (
              p.obs.readings.map((r) => (
                <div key={`${r.source}-${r.hour}`} className="flex items-center justify-between gap-2 text-[10.5px]">
                  <span className="num text-ink-3">
                    +{r.hour}h <span className="text-[9px] tracking-wider uppercase">{r.source === 'live' ? 'live' : 'archive'}</span>
                  </span>
                  <span className={r.hasEcho ? 'text-cyan' : 'text-ink-3'}>
                    {r.hasEcho
                      ? `echo ${Math.round(r.fraction * 100)}% · ${fmtNum(r.shiftKm, 0)} km ${compass16(r.shiftBearing)}`
                      : 'no echo'}
                  </span>
                </div>
              ))
            )}
            {p.obs.ready && (
              <div className="flex items-center justify-between gap-2 border-t border-line/60 pt-1 text-[10.5px]">
                <span className="text-ink-3">
                  {p.obs.applied}/{p.obs.anchors} applied
                </span>
                <span className={p.obs.nowKm > 0 ? 'text-emerald' : 'text-ink-3'}>
                  {p.obs.nowKm > 0
                    ? `shifted ${fmtNum(p.obs.nowKm, 0)} km ${compass16(p.obs.nowBearing)}`
                    : 'model position kept'}
                </span>
              </div>
            )}
            {p.obs.notes.map((n) => (
              <p key={n} className="text-[10px] text-ink-3">
                {n}
              </p>
            ))}
          </div>
        )}
        {p.enabled && <AirportWinds a={p.asos} unit={p.unit} />}
      </div>

      <MultiModelCheck e={p.ensemble} enabled={p.enabled} />

      <DownwindAq aq={p.aq} enabled={p.enabled} />

      <ArchiveStrip a={p.archive} archivedWind={p.enabled && p.archivedWind} nowMs={p.nowMs} />

      {p.enabled && p.archivedWind && (
        <p className="rounded border border-line bg-white/[0.03] px-2 py-1.5 text-[10.5px] leading-relaxed text-ink-2">
          {p.archive.pastWindow
            ? 'Archived wind: this release is older than the live 7-day GFS window, so the run replays the wind cube saved in this browser while the release was still covered'
            : 'Archived wind: live GFS is temporarily unavailable or rate-limited, so the run is replaying the wind cube saved in this browser'}
          {p.archive.replayingObs > 0 ? ', together with the radar / alert anchors and airport bias frozen during that week' : ''}.
        </p>
      )}

      {iaAirAlerts.length === 0 && (
        <div className="rounded border border-line bg-white/[0.02] px-2 py-1.5">
          <div className="flex items-center justify-between gap-1 text-[10px] tracking-wider text-ink-3 uppercase">
            <span className="flex items-center gap-1">
              <AlertTriangle size={11} className="text-ink-3" />
              Iowa air / hazmat watch
            </span>
            <span className="num text-[9.5px] text-ink-2">{!p.nwsReady ? 'checking…' : '0 in IA'}</span>
          </div>
          <p className="mt-1 text-[10px] leading-relaxed text-ink-3">
            {p.nwsReady
              ? `No active NWS air quality / hazmat alerts in Iowa right now${p.airAlerts.length > 0 ? ` (${p.airAlerts.length} elsewhere in US)` : ''}. Auto-checks every 5 min.`
              : 'Checking live NWS alert feed…'}
          </p>
        </div>
      )}

      <div>
        <div className="mb-1 flex items-center gap-1 text-[10px] tracking-wider text-ink-3 uppercase">
          <SlidersHorizontal size={11} /> Screening assumptions
        </div>
        <Slider
          label="Initial airborne"
          min={0.05}
          max={1}
          step={0.05}
          value={p.params.airborneFraction}
          onChange={(v) => p.onParams({ airborneFraction: v })}
          display={`${Math.round(p.params.airborneFraction * 100)}%`}
        />
        <div className="mt-1 mb-1 text-[12px] text-ink-1">Release mode</div>
        <Segmented<ReleaseMode>
          size="sm"
          value={releaseMode ?? 'blast'}
          onChange={(v) => p.onParams({ releaseMode: v })}
          ariaLabel="Release mode"
          options={[
            { value: 'blast', label: 'BLAST', title: 'Open detonation: hot cloud rises to a stabilised cap' },
            { value: 'fire', label: 'FIRE', title: 'Sustained fire: buoyant plume rise above the base height' },
            { value: 'vent', label: 'VENT', title: 'Fixed vent height, no plume rise' },
          ]}
        />
        <div className="mt-2 mb-1 text-[12px] text-ink-1">Release duration</div>
        <Segmented<number>
          size="sm"
          value={RELEASE_DURATIONS.some((d) => d.value === (p.params.durationMin ?? 0)) ? (p.params.durationMin ?? 0) : 0}
          onChange={(v) => p.onParams({ durationMin: v })}
          ariaLabel="Release duration"
          options={RELEASE_DURATIONS.map((d) => ({ value: d.value, label: d.label, title: d.title }))}
        />
        {releaseMode !== 'blast' && (
          <>
            <div className="mt-2 mb-1 text-[12px] text-ink-1">{releaseMode === 'fire' ? 'Fire base height' : 'Cloud vent height'}</div>
            <Segmented<number>
              size="sm"
              value={p.params.releaseHeightM}
              onChange={(v) => p.onParams({ releaseHeightM: v })}
              ariaLabel={releaseMode === 'fire' ? 'Fire base height' : 'Cloud vent height'}
              options={VENT_HEIGHTS.map((h) => ({ value: h, label: `${h}m` }))}
            />
          </>
        )}
        {releaseHead && (
          <div className="num mt-1.5 rounded border border-[#f472b6]/40 bg-[#f472b6]/10 px-2 py-1 text-[11px] text-[#f9a8d4]" title={s?.releaseSummary ?? undefined}>
            {releaseHead}
          </div>
        )}
        <p className="mt-0.5 text-[10px] leading-snug text-ink-3">
          {releaseMode
            ? RELEASE_CAPTION[releaseMode]
            : 'Vertical split: 70% of the mass starts at the vent height, 20% at ≥150 m and 10% at ≥500 m.'}
        </p>
        <div className="mt-2 mb-1 text-[12px] text-ink-1">Particle size mix</div>
        <Segmented<ParticleMix>
          size="sm"
          value={p.params.mix}
          onChange={(v) => p.onParams({ mix: v })}
          ariaLabel="Particle size mix"
          options={[
            { value: 'fine', label: 'FINE', title: 'Mostly sub-10 µm aerosol: travels far' },
            { value: 'mixed', label: 'MIXED', title: 'Broad 0.8–40 µm distribution' },
            { value: 'coarse', label: 'COARSE', title: 'Debris-coagulated particles: falls out near the source' },
          ]}
        />
        {!p.compareAll && !plumeMaterial(p.params.material).settling && (
          <p className="mt-0.5 text-[10px] leading-snug text-ink-3">
            Gas is molecular vapour (no particle diameter); size mix applies to particulate filters.
          </p>
        )}
      </div>

      <div>
        <div className="mb-0.5 flex items-center gap-1 text-[10px] tracking-wider text-ink-3 uppercase">
          <Layers size={11} /> Map layers
        </div>
        <Toggle label="Airborne cloud" checked={p.showCloud} onChange={p.onShowCloud} />
        <Toggle label="Ground deposition" checked={p.showDeposit} onChange={p.onShowDeposit} />
      </div>

      {p.extrapolated && (
        <p className="text-[10px] leading-relaxed text-amber">
          Beyond the wind-model horizon the last wind field is held constant. Treat later hours as a persistence estimate.
        </p>
      )}

      {p.depletedHour !== null && (
        <p className="text-[10px] leading-relaxed text-ink-3">
          From +{p.depletedHour}h less than 1% of the airborne mass is still aloft; later positions describe a
          trace residue, not the bulk plume.
        </p>
      )}

      {p.offGrid && (
        <p className="text-[10px] leading-relaxed text-amber">
          Part of the plume left the wind grid: those particles hold their last wind, so the far tail is indicative only.
        </p>
      )}

      <div>
        <div className="mb-1 flex items-center gap-1 text-[10px] tracking-wider text-ink-3 uppercase">
          <MapPin size={11} /> 7-day state arrival
        </div>
        {p.daySeries.length === 0 ? (
          <p className="text-[11px] text-ink-3">Turn the layer on to compute the 7-day drift.</p>
        ) : (
          <table className="w-full text-[10px]">
            <thead>
              <tr className="text-left text-ink-3">
                <th className="py-0.5 font-normal">T+</th>
                <th className="py-0.5 font-normal">Day</th>
                <th className="py-0.5 font-normal">State</th>
                <th className="py-0.5 font-normal">Dir</th>
                <th className="py-0.5 text-right font-normal">km</th>
                <th className="py-0.5 text-right font-normal">P90</th>
              </tr>
            </thead>
            <tbody>
              {p.daySeries.map((d) => (
                <tr key={d.leadH} className="border-t border-line text-ink-1">
                  <td className="py-0.5">{dayLabel(d.leadH)}</td>
                  <td className="py-0.5 text-ink-2">{shortDayLabel(d.t)}</td>
                  <td className="py-0.5">{d.state ?? '—'}</td>
                  <td className="py-0.5 text-ink-2">{compass16(d.bearing)}</td>
                  <td className="num py-0.5 text-right">{fmtNum(d.distanceKm, 0)}</td>
                  <td className="num py-0.5 text-right">{fmtNum(d.spreadKm, 0)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <p className="text-[10px] leading-relaxed text-ink-3">
        Wind-modeled awareness tool (not live sensors). Solid white line = past wind history (up to 7 days back);
        dashed pink = forward forecast; violet = airborne cloud; amber→red = cumulative fallout. Your pinned spot &amp;
        release time stay saved in this browser.
      </p>
    </section>
  );
}
