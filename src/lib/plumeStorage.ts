// Browser persistence for the active plume / pollution tracking event.
// Keeps the spotted source, release time, and screening parameters remembered
// across page reloads and multi-day tracking sessions (no server needed).
import type { PlumeModelParams } from './dispersion';
import type { ReleaseMode } from './plumePhysics';
import type { PlumeSource } from './plume';
import { DEFAULT_PLUME_MATERIAL, isPlumeMaterialId } from './plumeMaterials';

const STORAGE_KEY = 'stormeye:plume-event:v1';

export interface SavedPlumeEvent {
  enabled: boolean;
  source: PlumeSource;
  startMs: number;
  params: PlumeModelParams;
  /** All 5 material filters overlaid together (`pm=all`). */
  compareAll?: boolean;
  /** Observation correction (radar echo + alert anchors) enabled. */
  obs: boolean;
  /** Last pinned scrubber hour (omitted while following the live clock). */
  hour?: number;
  savedAt: number;
}

const MIN_START_MS = Date.UTC(2000, 0, 1);
const MAX_START_MS = Date.UTC(2100, 0, 1);

function isFiniteNum(x: unknown): x is number {
  return typeof x === 'number' && Number.isFinite(x);
}

export function parseSavedPlumeEvent(raw: unknown): SavedPlumeEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const src = r.source as Record<string, unknown> | undefined;
  const par = r.params as Record<string, unknown> | undefined;
  if (!src || !isFiniteNum(src.lat) || !isFiniteNum(src.lon) || typeof src.label !== 'string') return null;
  if (Math.abs(src.lat) > 90 || Math.abs(src.lon) > 180) return null;
  if (!isFiniteNum(r.startMs) || r.startMs < MIN_START_MS || r.startMs > MAX_START_MS) return null;
  if (!par || !isFiniteNum(par.airborneFraction) || !isFiniteNum(par.releaseHeightM)) return null;
  if (par.mix !== 'fine' && par.mix !== 'mixed' && par.mix !== 'coarse') return null;
  // Events saved before release modes existed default to the blast puff.
  const releaseMode: ReleaseMode =
    par.releaseMode === 'blast' || par.releaseMode === 'fire' || par.releaseMode === 'vent' ? par.releaseMode : 'blast';
  const durationMin = isFiniteNum(par.durationMin) ? Math.max(0, Math.min(24 * 60, par.durationMin)) : 0;
  return {
    enabled: Boolean(r.enabled),
    source: { lat: src.lat, lon: src.lon, label: src.label.slice(0, 80) },
    startMs: Math.round(r.startMs),
    params: {
      airborneFraction: Math.max(0.05, Math.min(1, par.airborneFraction)),
      releaseHeightM: Math.max(1, Math.min(5000, par.releaseHeightM)),
      mix: par.mix,
      releaseMode,
      durationMin,
      // Events saved before the material filter existed are lead.
      material: isPlumeMaterialId(par.material) ? par.material : DEFAULT_PLUME_MATERIAL,
    },
    ...(r.compareAll === true ? { compareAll: true } : {}),
    obs: typeof r.obs === 'boolean' ? r.obs : true,
    ...(isFiniteNum(r.hour) ? { hour: Math.max(0, Math.min(24 * 7, Math.round(r.hour))) } : {}),
    savedAt: isFiniteNum(r.savedAt) ? r.savedAt : Date.now(),
  };
}

export function loadSavedPlumeEvent(): SavedPlumeEvent | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    const txt = localStorage.getItem(STORAGE_KEY);
    if (!txt) return null;
    return parseSavedPlumeEvent(JSON.parse(txt));
  } catch {
    return null;
  }
}

export function savePlumeEvent(event: SavedPlumeEvent): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(event));
  } catch {
    /* ignore quota / private-browsing errors */
  }
}

export function clearSavedPlumeEvent(): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
}
