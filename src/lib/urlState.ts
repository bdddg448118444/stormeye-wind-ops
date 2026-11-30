// Shareable URL query state: ?eye=lat,lon&label=..&mode=..&level=..&follow=1&radar=..&states=0
import { LEVELS, type LevelKey } from './grid';
import { PLUME_MAX_H } from './plume';
import { TRACK_MODE_KEYS, type TrackMode } from './trajectory';
import type { LatLon } from './geo';
import { DEFAULT_PLUME_MATERIAL, isPlumeMaterialId, type PlumeMaterialId } from './plumeMaterials';

export const RADAR_MODES = ['auto', 'hd', 'loop', 'off'] as const;
export type RadarMode = (typeof RADAR_MODES)[number];

export interface UrlState {
  eye: LatLon | null;
  label: string;
  mode: TrackMode;
  level: LevelKey;
  follow: boolean;
  radar: RadarMode;
  /** US state boundaries overlay (serialised only when off, as `states=0`). */
  states: boolean;
  /** IAAAP / Iowa 7-day plume drift layer. */
  plume: boolean;
  /** Ground PM2.5 air-quality meters layer (serialised only when on, as `aq=1`). */
  aq?: boolean;
  /** Pinned forecast hour; omitted when the view follows the live clock. */
  plumeHour?: number;
  /** Custom plume release epoch ms (omitted when default). */
  plumeStart?: number | null;
  /** Custom plume source coordinate + label (omitted when default IAAAP). */
  plumeSource?: (LatLon & { label?: string }) | null;
  /** Plume material / particulate filter; serialised as `pm=<id>` only when not lead. */
  plumeMaterial?: PlumeMaterialId;
  /** Compare all 5 material filters overlaid together (`pm=all`). */
  plumeCompareAll?: boolean;
}

export const DEFAULT_URL_STATE: UrlState = {
  eye: null,
  label: '',
  mode: 'steering',
  level: '850',
  follow: false,
  radar: 'loop',
  states: true,
  plume: false,
  plumeHour: 0,
};

/** Parse "lat, lon" / "lat lon" text. Returns null unless both are valid numbers in range. */
export function parseLatLon(text: string | null | undefined): LatLon | null {
  if (!text) return null;
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*[°]?\s*([NS])?\s*[,;\s]\s*(-?\d+(?:\.\d+)?)\s*[°]?\s*([EW])?\s*$/i.exec(text);
  if (!m) return null;
  let lat = Number(m[1]);
  let lon = Number(m[3]);
  if (m[2]?.toUpperCase() === 'S') lat = -Math.abs(lat);
  if (m[4]?.toUpperCase() === 'W') lon = -Math.abs(lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { lat, lon };
}

const round4 = (x: number) => Math.round(x * 1e4) / 1e4;

export function serializeUrlState(s: UrlState): string {
  const q = new URLSearchParams();
  if (s.eye) {
    q.set('eye', `${round4(s.eye.lat)},${round4(s.eye.lon)}`);
    if (s.label) q.set('label', s.label.slice(0, 80));
  }
  q.set('mode', s.mode);
  q.set('level', s.level);
  if (s.follow) q.set('follow', '1');
  q.set('radar', s.radar);
  if (!s.states) q.set('states', '0');
  if (s.plume) q.set('plume', '1');
  if (s.aq) q.set('aq', '1');
  if (s.plumeHour && s.plumeHour > 0) q.set('ph', String(Math.round(s.plumeHour)));
  if (typeof s.plumeStart === 'number' && Number.isFinite(s.plumeStart)) {
    q.set('pt', String(Math.round(s.plumeStart)));
  }
  if (s.plumeSource) {
    q.set('ps', `${round4(s.plumeSource.lat)},${round4(s.plumeSource.lon)}`);
    if (s.plumeSource.label) q.set('psl', s.plumeSource.label.slice(0, 80));
  }
  if (s.plumeCompareAll) q.set('pm', 'all');
  else if (s.plumeMaterial && s.plumeMaterial !== DEFAULT_PLUME_MATERIAL) q.set('pm', s.plumeMaterial);
  return q.toString();
}

const MIN_PLUME_START_MS = Date.UTC(2000, 0, 1);
const MAX_PLUME_START_MS = Date.UTC(2100, 0, 1);

export function parseUrlState(search: string): UrlState {
  const q = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const eye = parseLatLon(q.get('eye'));
  const mode = q.get('mode') as TrackMode | null;
  const level = q.get('level') as LevelKey | null;
  const radar = q.get('radar') as RadarMode | null;
  const follow = q.get('follow');
  const states = q.get('states');
  // `ph` is canonical; `plumeHour` is accepted as a readable alias for shared links.
  const ph = Number(q.get('ph') ?? q.get('plumeHour'));
  const ptRaw = q.get('pt');
  const ptNum = ptRaw ? Number(ptRaw) : NaN;
  const psCoord = parseLatLon(q.get('ps'));
  const psl = q.get('psl')?.slice(0, 80);
  const out: UrlState = {
    eye,
    label: eye ? (q.get('label') ?? '').slice(0, 80) : '',
    mode: mode && TRACK_MODE_KEYS.includes(mode) ? mode : DEFAULT_URL_STATE.mode,
    level: level && (LEVELS as readonly string[]).includes(level) ? level : DEFAULT_URL_STATE.level,
    follow: follow === '1' || follow === 'true',
    radar: radar && (RADAR_MODES as readonly string[]).includes(radar) ? radar : DEFAULT_URL_STATE.radar,
    states: !(states === '0' || states === 'false' || states === 'off'),
    plume: q.get('plume') === '1' || q.get('plume') === 'true',
    plumeHour: Number.isFinite(ph) ? Math.max(0, Math.min(PLUME_MAX_H, Math.round(ph))) : 0,
  };
  if (q.get('aq') === '1' || q.get('aq') === 'true') out.aq = true;
  if (Number.isFinite(ptNum) && ptNum >= MIN_PLUME_START_MS && ptNum <= MAX_PLUME_START_MS) {
    out.plumeStart = Math.round(ptNum);
  }
  if (psCoord) out.plumeSource = psl ? { ...psCoord, label: psl } : psCoord;
  const pm = q.get('pm');
  if (pm === 'all') out.plumeCompareAll = true;
  else if (isPlumeMaterialId(pm)) out.plumeMaterial = pm;
  return out;
}
