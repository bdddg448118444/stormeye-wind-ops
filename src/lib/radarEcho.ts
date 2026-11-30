// Radar echo sampling for the plume layer.
//
// The IEM NEXRAD composite tiles are CORS-open PNGs, so a purely static app can
// read their pixels. That turns the radar layer from decoration into a
// measurement: where the precipitation mass actually sits around a waypoint.
// Precipitation is not the plume itself, so callers must weight this evidence
// rather than treat it as a direct plume position.
import type { LatLon } from './geo';

const NEXRAD_BASE = 'https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/nexrad-n0q-900913';
/** The one radar tile template: the map layer and the pixel sampler share it. */
export const NEXRAD_TILES = `${NEXRAD_BASE}/{z}/{x}/{y}.png`;
export const RADAR_TILE_URL = (z: number, x: number, y: number) => `${NEXRAD_BASE}/${z}/${x}/${y}.png`;

/** Slippy-map tile index plus the fractional position inside that tile. */
export function lonLatToTile(lon: number, lat: number, z: number): { x: number; y: number; fx: number; fy: number } {
  const n = 2 ** z;
  const clampedLat = Math.max(-85, Math.min(85, lat));
  const latRad = (clampedLat * Math.PI) / 180;
  const xf = ((lon + 180) / 360) * n;
  const yf = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;
  const x = Math.floor(xf);
  const y = Math.floor(yf);
  return { x, y, fx: xf - x, fy: yf - y };
}

/** Web-mercator ground resolution at a latitude and zoom, metres per pixel. */
export function metresPerPixel(lat: number, z: number): number {
  return (156_543.03392 * Math.cos((Math.max(-85, Math.min(85, lat)) * Math.PI) / 180)) / 2 ** z;
}

/** Zoom that maps `radiusKm` onto roughly `targetPx` pixels (radar tiles are 256 px). */
export function zoomForRadius(lat: number, radiusKm: number, targetPx = 44): number {
  const mpp = (radiusKm * 1000) / targetPx;
  const z = Math.log2((156_543.03392 * Math.cos((lat * Math.PI) / 180)) / mpp);
  return Math.max(4, Math.min(9, Math.round(z)));
}

export interface EchoPatch {
  /** Fraction of the disc covered by echo (alpha above threshold). */
  fraction: number;
  /** Echo centroid offset from the disc centre, in pixels (down is south). */
  dxPx: number;
  dyPx: number;
  /** Echo pixel count inside the disc. */
  count: number;
  /** Pixels examined inside the disc. */
  samples: number;
}

/**
 * Echo coverage and alpha-weighted centroid inside a disc of an RGBA tile.
 * Transparent tile background (alpha 0) is "no echo".
 */
export function echoPatch(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  cx: number,
  cy: number,
  radius: number,
  threshold = 32,
): EchoPatch {
  let count = 0;
  let samples = 0;
  let wsum = 0;
  let sx = 0;
  let sy = 0;
  const r2 = radius * radius;
  const x0 = Math.max(0, Math.floor(cx - radius));
  const x1 = Math.min(width - 1, Math.ceil(cx + radius));
  const y0 = Math.max(0, Math.floor(cy - radius));
  const y1 = Math.min(height - 1, Math.ceil(cy + radius));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const dx = x - cx;
      const dy = y - cy;
      if (dx * dx + dy * dy > r2) continue;
      samples++;
      const a = rgba[(y * width + x) * 4 + 3];
      if (a <= threshold) continue;
      count++;
      wsum += a;
      sx += a * dx;
      sy += a * dy;
    }
  }
  return {
    fraction: samples > 0 ? count / samples : 0,
    dxPx: wsum > 0 ? sx / wsum : 0,
    dyPx: wsum > 0 ? sy / wsum : 0,
    count,
    samples,
  };
}

/** Echo coverage below this is treated as "no measurable echo". */
export const MIN_ECHO_FRACTION = 0.02;

/** Offset from the sampled point to the radar echo centroid, km and bearing. */
export interface EchoSample {
  hasEcho: boolean;
  fraction: number;
  shiftKm: number;
  /** Bearing from the waypoint to the echo centroid, degrees. */
  shiftBearing: number;
  zoom: number;
  at: LatLon;
}

export function echoSampleFromPatch(patch: EchoPatch, at: LatLon, zoom: number): EchoSample {
  const hasEcho = patch.fraction >= MIN_ECHO_FRACTION;
  if (!hasEcho) {
    return { hasEcho: false, fraction: patch.fraction, shiftKm: 0, shiftBearing: 0, zoom, at };
  }
  const mpp = metresPerPixel(at.lat, zoom);
  const eastKm = (patch.dxPx * mpp) / 1000;
  const northKm = (-patch.dyPx * mpp) / 1000;
  const shiftKm = Math.hypot(eastKm, northKm);
  if (shiftKm < 0.25) return { hasEcho: true, fraction: patch.fraction, shiftKm: 0, shiftBearing: 0, zoom, at };
  const bearing = (Math.atan2(eastKm, northKm) * 180) / Math.PI;
  return {
    hasEcho: true,
    fraction: patch.fraction,
    shiftKm,
    shiftBearing: (bearing + 360) % 360,
    zoom,
    at,
  };
}

function makeCanvas(width: number, height: number): OffscreenCanvas | HTMLCanvasElement {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(width, height);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

type Any2DContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

async function readTile(url: string, signal?: AbortSignal): Promise<ImageData> {
  const res = await fetch(url, { mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', signal });
  if (!res.ok) throw new Error(`radar tile HTTP ${res.status}`);
  const blob = await res.blob();
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = makeCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext('2d') as Any2DContext | null;
    if (!ctx) throw new Error('canvas 2d unavailable');
    ctx.drawImage(bitmap, 0, 0);
    return ctx.getImageData(0, 0, bitmap.width, bitmap.height);
  } finally {
    bitmap.close?.();
  }
}

/** Tile block and composite-relative disc centre covering a disc around a point. */
export interface TileWindow {
  x0: number;
  y0: number;
  cols: number;
  rows: number;
  /** Disc centre in composite pixels. */
  cx: number;
  cy: number;
}

export function tileWindow(tile: { x: number; y: number; fx: number; fy: number }, radiusPx: number, size = 256): TileWindow {
  const px = tile.fx * size;
  const py = tile.fy * size;
  const x0 = tile.x + Math.floor((px - radiusPx) / size);
  const x1 = tile.x + Math.floor((px + radiusPx) / size);
  const y0 = tile.y + Math.floor((py - radiusPx) / size);
  const y1 = tile.y + Math.floor((py + radiusPx) / size);
  // px/py are offsets inside tile x/y, so the composite centre has to re-add the
  // tiles trimmed off the top-left — not subtract the absolute tile index.
  return { x0, y0, cols: x1 - x0 + 1, rows: y1 - y0 + 1, cx: (tile.x - x0) * size + px, cy: (tile.y - y0) * size + py };
}

const TILE = 256;

/**
 * Measure radar echo around a point. Fetches only the tiles the disc actually
 * covers (one near a tile centre, up to four near a corner) and composites them
 * so the disc is never clipped by a tile seam.
 */
export async function sampleRadarEcho(
  at: LatLon,
  opts: {
    radiusKm?: number;
    zoom?: number;
    /** Highest zoom the tile source serves (RainViewer: 7). */
    maxZoom?: number;
    signal?: AbortSignal;
    /** Tile source; defaults to live IEM NEXRAD. */
    tileUrl?: (z: number, x: number, y: number) => string;
  } = {},
): Promise<EchoSample> {
  const radiusKm = Math.max(10, opts.radiusKm ?? 80);
  const tileUrl = opts.tileUrl ?? RADAR_TILE_URL;
  const zoom = Math.min(opts.maxZoom ?? Infinity, opts.zoom ?? zoomForRadius(at.lat, radiusKm));
  const mpp = metresPerPixel(at.lat, zoom);
  const radiusPx = Math.max(6, Math.min(96, (radiusKm * 1000) / mpp));
  const tile = lonLatToTile(at.lon, at.lat, zoom);
  const win = tileWindow(tile, radiusPx, TILE);

  const composite = makeCanvas(win.cols * TILE, win.rows * TILE);
  const ctx = composite.getContext('2d') as Any2DContext | null;
  if (!ctx) throw new Error('canvas 2d unavailable');
  const tiles: ImageData[] = await Promise.all(
    Array.from({ length: win.cols * win.rows }, async (_, i) => {
      const tx = win.x0 + (i % win.cols);
      const ty = win.y0 + Math.floor(i / win.cols);
      return readTile(tileUrl(zoom, tx, ty), opts.signal);
    }),
  );
  tiles.forEach((img, i) => {
    const ox = (i % win.cols) * TILE;
    const oy = Math.floor(i / win.cols) * TILE;
    if (img.width === TILE && img.height === TILE) {
      ctx.putImageData(img, ox, oy);
      return;
    }
    // IEM always serves 256 px, but a CDN edge may resize: draw via a bitmap.
    const tmp = makeCanvas(img.width, img.height);
    (tmp.getContext('2d') as Any2DContext | null)?.putImageData(img, 0, 0);
    ctx.drawImage(tmp as CanvasImageSource, ox, oy, TILE, TILE);
  });

  const full = ctx.getImageData(0, 0, win.cols * TILE, win.rows * TILE);
  const patch = echoPatch(full.data, win.cols * TILE, win.rows * TILE, win.cx, win.cy, radiusPx);
  return echoSampleFromPatch(patch, at, zoom);
}

// ---------- What to sample, and from which radar ----------
//
// The IEM NEXRAD tile is always the *current* composite, so it may only be
// read for the current moment. Past waypoints are measured only against a
// genuinely timestamped RainViewer frame from the same moment; when no such
// frame exists no reading is made at all, rather than projecting today's echo
// onto yesterday's position.

const HOUR = 3_600_000;
/** RainViewer's public tiles stop at zoom 7. */
export const RAINVIEWER_MAX_ZOOM = 7;
/** A RainViewer frame matches a waypoint hour when it is this close in time. */
export const ARCHIVE_MATCH_MS = 15 * 60_000;
/** RainViewer's public past loop spans about two hours. */
export const ARCHIVE_LOOKBACK_MS = 2 * HOUR;

export interface RadarFrameLike {
  /** Frame valid time, epoch ms. */
  time: number;
  /** Tile template with `{z}/{x}/{y}` placeholders. */
  url: string;
}

export type EchoSource = 'live' | 'archive';

export interface EchoSamplePlan {
  /** Whole hours since release. */
  hour: number;
  /** Observation time, epoch ms: now for live, the frame's own time for archive. */
  timeMs: number;
  source: EchoSource;
  /** Archive only: the matched frame. */
  frame?: RadarFrameLike;
}

/** Tile URL builder for a `{z}/{x}/{y}` template. */
export function templateTileUrl(template: string): (z: number, x: number, y: number) => string {
  return (z, x, y) => template.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y));
}

/** Frame nearest to `targetMs` within `toleranceMs`, or null. */
export function matchRadarFrame(
  frames: readonly RadarFrameLike[],
  targetMs: number,
  toleranceMs = ARCHIVE_MATCH_MS,
): RadarFrameLike | null {
  let best: RadarFrameLike | null = null;
  let bestD = Infinity;
  for (const f of frames) {
    const d = Math.abs(f.time - targetMs);
    if (d <= toleranceMs && d < bestD) {
      best = f;
      bestD = d;
    }
  }
  return best;
}

/**
 * Radar readings worth taking for a release at `startMs`, as of `nowMs`:
 * one live NEXRAD reading for the current moment (while 1 h <= elapsed <=
 * `maxH`), plus one archive reading for each recent waypoint hour that has a
 * timestamped RainViewer frame within +/-15 min. Never a live tile on a past hour.
 */
export function planEchoSamples(
  startMs: number,
  nowMs: number,
  frames: readonly RadarFrameLike[],
  maxH: number,
): EchoSamplePlan[] {
  const out: EchoSamplePlan[] = [];
  if (!Number.isFinite(startMs) || !Number.isFinite(nowMs)) return out;
  const elapsedH = Math.floor((nowMs - startMs) / HOUR);
  const first = Math.max(1, Math.ceil((nowMs - ARCHIVE_LOOKBACK_MS - startMs) / HOUR));
  const last = Math.min(maxH, elapsedH);
  for (let h = first; h <= last; h++) {
    const target = startMs + h * HOUR;
    // The current hour is the live reading's job; archive is for the genuinely past.
    if (target > nowMs - ARCHIVE_MATCH_MS) continue;
    const frame = matchRadarFrame(frames, target);
    if (frame) out.push({ hour: h, timeMs: frame.time, source: 'archive', frame });
  }
  if (elapsedH >= 1 && elapsedH <= maxH) out.push({ hour: elapsedH, timeMs: nowMs, source: 'live' });
  return out;
}
