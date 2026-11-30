// High-FPS canvas wind streamlines synchronised with a MapLibre camera.
//
// Particles live in lon/lat so they stay glued to the map. Each frame they
// are advected by the current FrameField and drawn as short glowing segments
// on a retina canvas whose older pixels fade out, producing trails. Segments
// are batched into speed-colour buckets so a frame needs ~40 strokes total.
import type { Map as MLMap } from 'maplibre-gl';
import type { FrameField } from '../lib/grid';
import { SPEED_MAX, speedRGB } from '../lib/colors';

export interface ParticleOptions {
  enabled: boolean;
  /** Number of particles. */
  count: number;
  /** Speed multiplier. */
  speed: number;
  /** Trail persistence 0..1 (higher = longer trails). */
  trail: number;
  /** Speed colour wash under the streamlines. */
  wash: boolean;
}

const BUCKET_MPH = 5;
const N_BUCKETS = Math.floor(SPEED_MAX / BUCKET_MPH) + 1;
const BUCKET_COLORS = Array.from({ length: N_BUCKETS }, (_, k) => {
  const [r, g, b] = speedRGB(k * BUCKET_MPH + BUCKET_MPH / 2);
  return `rgba(${r},${g},${b},0.9)`;
});
/** Screen pixels moved per frame per mph at speed 1x. */
const PX_PER_MPH = 0.028;
const WASH_CELL = 10;
const TILE_SIZE = 512;

const mercX = (lon: number) => (lon + 180) / 360;
const mercY = (lat: number) => {
  const s = Math.sin((Math.max(-85, Math.min(85, lat)) * Math.PI) / 180);
  return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
};
const invMercY = (y: number) => (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI;

export class ParticleEngine {
  private map: MLMap;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private wash: HTMLCanvasElement;
  private washCtx: CanvasRenderingContext2D;
  private washBuf: HTMLCanvasElement;
  /** Scratch copy of the trail canvas used to translate trails on pure pans. */
  private shiftBuf: HTMLCanvasElement;
  private field: FrameField | null = null;
  private opts: ParticleOptions = { enabled: true, count: 3500, speed: 1, trail: 0.9, wash: true };

  private lon = new Float64Array(0);
  private lat = new Float64Array(0);
  private age = new Uint16Array(0);
  private maxAge = new Uint16Array(0);
  private segRaw = new Float32Array(0);
  private segSorted = new Float32Array(0);
  private segB = new Uint8Array(0);
  private segN = new Uint32Array(N_BUCKETS);
  private segOff = new Uint32Array(N_BUCKETS + 1);
  private uv = new Float64Array(2);

  private W = 0;
  private H = 0;
  private dpr = 1;
  private world = 0;
  private cx = 0;
  private cy = 0;
  /** True while the camera zooms: trails are wiped instead of faded. */
  private moving = false;
  /** Zoom changed during the current camera move (needs a full reseed). */
  private zoomedThisMove = false;
  private washDirty = true;
  private trailsEmpty = true;
  private panRemX = 0;
  private panRemY = 0;
  private raf = 0;
  private lastT = 0;
  private destroyed = false;
  private readonly off: (() => void)[] = [];

  constructor(map: MLMap) {
    this.map = map;
    this.wash = document.createElement('canvas');
    this.canvas = document.createElement('canvas');
    for (const c of [this.wash, this.canvas]) {
      c.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;';
    }
    this.wash.style.opacity = '0.42';
    this.wash.style.mixBlendMode = 'screen';
    this.canvas.className = 'particle-canvas';
    // Insert right after the map's WebGL canvas so markers/popups stay on top.
    const glCanvas = map.getCanvas();
    glCanvas.after(this.wash);
    this.wash.after(this.canvas);
    this.ctx = this.canvas.getContext('2d')!;
    this.washCtx = this.wash.getContext('2d')!;
    this.washBuf = document.createElement('canvas');
    this.shiftBuf = document.createElement('canvas');

    const on = (ev: 'movestart' | 'move' | 'moveend' | 'resize', fn: () => void) => {
      map.on(ev, fn);
      this.off.push(() => map.off(ev, fn));
    };
    on('movestart', () => {
      this.zoomedThisMove = false;
    });
    on('move', () => {
      const { world, cx, cy } = this;
      this.updateTransform();
      if (Math.abs(this.world - world) > 1e-6) {
        // Zoom: old trails no longer line up, wipe them while the zoom runs.
        this.moving = true;
        this.zoomedThisMove = true;
      } else {
        // Pure pan (drag, follow-eye): slide the trails with the map so the
        // streamlines stay long and continuous instead of being wiped.
        this.shiftTrails(cx - this.cx, cy - this.cy);
      }
      this.washDirty = true;
    });
    on('moveend', () => {
      this.moving = false;
      this.updateTransform();
      if (this.zoomedThisMove) {
        this.clearTrails();
        this.reseedAll();
      }
      this.zoomedThisMove = false;
      this.washDirty = true;
    });
    on('resize', () => this.resize());

    this.resize();
    this.allocate(this.opts.count);
    this.raf = requestAnimationFrame(this.frame);
  }

  setField(field: FrameField | null) {
    const first = !this.field && field;
    this.field = field;
    this.washDirty = true;
    if (first) this.reseedAll();
  }

  setOptions(p: Partial<ParticleOptions>) {
    const prev = this.opts;
    this.opts = { ...prev, ...p };
    if (this.opts.count !== prev.count) this.allocate(this.opts.count);
    if (this.opts.wash !== prev.wash) {
      this.washDirty = true;
      if (!this.opts.wash) this.washCtx.clearRect(0, 0, this.wash.width, this.wash.height);
    }
    if (!this.opts.enabled) this.clearTrails();
  }

  destroy() {
    this.destroyed = true;
    cancelAnimationFrame(this.raf);
    this.off.forEach((f) => f());
    this.canvas.remove();
    this.wash.remove();
  }

  private resize() {
    const c = this.map.getContainer();
    this.W = c.clientWidth;
    this.H = c.clientHeight;
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    for (const cv of [this.canvas, this.wash]) {
      cv.width = Math.max(1, Math.round(this.W * this.dpr));
      cv.height = Math.max(1, Math.round(this.H * this.dpr));
    }
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.washCtx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.updateTransform();
    this.reseedAll();
    this.washDirty = true;
  }

  private updateTransform() {
    const c = this.map.getCenter();
    this.world = TILE_SIZE * 2 ** this.map.getZoom();
    this.cx = mercX(c.lng) * this.world;
    this.cy = mercY(c.lat) * this.world;
  }

  private projX(lon: number) {
    let x = mercX(lon) * this.world - this.cx;
    if (x > this.world / 2) x -= this.world;
    else if (x < -this.world / 2) x += this.world;
    return x + this.W / 2;
  }
  private projY(lat: number) {
    return mercY(lat) * this.world - this.cy + this.H / 2;
  }
  private unprojLon(x: number) {
    return ((x - this.W / 2 + this.cx) / this.world) * 360 - 180;
  }
  private unprojLat(y: number) {
    return invMercY((y - this.H / 2 + this.cy) / this.world);
  }

  private allocate(n: number) {
    this.lon = new Float64Array(n);
    this.lat = new Float64Array(n);
    this.age = new Uint16Array(n);
    this.maxAge = new Uint16Array(n);
    this.segRaw = new Float32Array(n * 4);
    this.segSorted = new Float32Array(n * 4);
    this.segB = new Uint8Array(n);
    this.reseedAll();
  }

  /** Screen rectangle where data exists, or null. */
  private spawnRect(): [number, number, number, number] | null {
    if (!this.field || this.W === 0) return null;
    const b = this.field.bounds;
    const x0 = Math.max(0, this.projX(b.west));
    const x1 = Math.min(this.W, this.projX(b.east));
    const y0 = Math.max(0, this.projY(b.north));
    const y1 = Math.min(this.H, this.projY(b.south));
    if (x1 - x0 < 2 || y1 - y0 < 2) return null;
    return [x0, y0, x1, y1];
  }

  private seed(k: number, rect: [number, number, number, number] | null, randomAge: boolean) {
    if (!rect) {
      this.lon[k] = NaN;
      this.lat[k] = NaN;
      return;
    }
    const x = rect[0] + Math.random() * (rect[2] - rect[0]);
    const y = rect[1] + Math.random() * (rect[3] - rect[1]);
    this.lon[k] = this.unprojLon(x);
    this.lat[k] = this.unprojLat(y);
    this.maxAge[k] = 50 + Math.floor(Math.random() * 90);
    this.age[k] = randomAge ? Math.floor(Math.random() * this.maxAge[k]) : 0;
  }

  private reseedAll() {
    this.updateTransform();
    const rect = this.spawnRect();
    for (let k = 0; k < this.lon.length; k++) this.seed(k, rect, true);
  }

  private shiftTrails(dx: number, dy: number) {
    if (!dx && !dy) return;
    const w = this.canvas.width;
    const h = this.canvas.height;
    if (Math.abs(dx) >= this.W || Math.abs(dy) >= this.H) {
      this.clearTrails();
      return;
    }
    const sx = dx * this.dpr + this.panRemX;
    const sy = dy * this.dpr + this.panRemY;
    const ix = Math.round(sx);
    const iy = Math.round(sy);
    this.panRemX = sx - ix;
    this.panRemY = sy - iy;
    if (!ix && !iy) return;
    if (this.shiftBuf.width !== w || this.shiftBuf.height !== h) {
      this.shiftBuf.width = w;
      this.shiftBuf.height = h;
    }
    const b = this.shiftBuf.getContext('2d')!;
    b.globalCompositeOperation = 'copy';
    b.drawImage(this.canvas, 0, 0);
    const ctx = this.ctx;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = 'copy';
    ctx.drawImage(this.shiftBuf, ix, iy);
    ctx.restore();
  }

  private clearTrails() {
    this.panRemX = 0;
    this.panRemY = 0;
    if (this.trailsEmpty) return;
    this.ctx.clearRect(0, 0, this.W, this.H);
    this.trailsEmpty = true;
  }

  private frame = (t: number) => {
    if (this.destroyed) return;
    this.raf = requestAnimationFrame(this.frame);
    const dtScale = this.lastT ? Math.min(3, Math.max(0.25, (t - this.lastT) / 16.667)) : 1;
    this.lastT = t;
    if (this.opts.wash && this.washDirty) this.drawWash();
    if (!this.opts.enabled || !this.field) {
      this.clearTrails();
      return;
    }
    this.step(dtScale);
  };

  private step(dtScale: number) {
    const ctx = this.ctx;
    const field = this.field!;
    this.trailsEmpty = false;
    // Fade previous trails (or wipe while the camera moves to avoid smearing).
    if (this.moving) {
      ctx.clearRect(0, 0, this.W, this.H);
    } else {
      ctx.globalCompositeOperation = 'destination-in';
      ctx.fillStyle = `rgba(0,0,0,${0.75 + 0.235 * this.opts.trail})`;
      ctx.fillRect(0, 0, this.W, this.H);
    }
    ctx.globalCompositeOperation = 'lighter';

    this.segN.fill(0);
    const rect = this.spawnRect();
    const degPerPx = 360 / this.world;
    const k = PX_PER_MPH * this.opts.speed * dtScale * degPerPx;
    const uv = this.uv;
    const n = this.lon.length;
    const raw = this.segRaw;
    let m = 0;
    for (let p = 0; p < n; p++) {
      let lon = this.lon[p];
      let lat = this.lat[p];
      if (lon !== lon || ++this.age[p] > this.maxAge[p]) {
        this.seed(p, rect, false);
        continue;
      }
      if (!field.uv(lat, lon, uv)) {
        this.seed(p, rect, false);
        continue;
      }
      const u = uv[0];
      const v = uv[1];
      const x0 = this.projX(lon);
      const y0 = this.projY(lat);
      const coslat = Math.cos((lat * Math.PI) / 180);
      lon += u * k;
      lat += v * k * coslat;
      this.lon[p] = lon;
      this.lat[p] = lat;
      const x1 = this.projX(lon);
      const y1 = this.projY(lat);
      if (x1 < -20 || x1 > this.W + 20 || y1 < -20 || y1 > this.H + 20) {
        this.seed(p, rect, false);
        continue;
      }
      const b = Math.min(N_BUCKETS - 1, Math.floor(Math.hypot(u, v) / BUCKET_MPH));
      const i = m * 4;
      raw[i] = x0;
      raw[i + 1] = y0;
      raw[i + 2] = x1;
      raw[i + 3] = y1;
      this.segB[m++] = b;
      this.segN[b]++;
    }

    // Counting sort segments by colour bucket → one stroke per bucket.
    const off = this.segOff;
    off[0] = 0;
    for (let b = 0; b < N_BUCKETS; b++) off[b + 1] = off[b] + this.segN[b];
    const cursor = off.slice(0, N_BUCKETS);
    const sorted = this.segSorted;
    for (let s = 0; s < m; s++) {
      const dst = cursor[this.segB[s]]++ * 4;
      const src = s * 4;
      sorted[dst] = raw[src];
      sorted[dst + 1] = raw[src + 1];
      sorted[dst + 2] = raw[src + 2];
      sorted[dst + 3] = raw[src + 3];
    }

    ctx.lineCap = 'round';
    ctx.lineWidth = 1.25;
    for (let b = 0; b < N_BUCKETS; b++) {
      if (!this.segN[b]) continue;
      ctx.strokeStyle = BUCKET_COLORS[b];
      ctx.beginPath();
      for (let s = off[b]; s < off[b + 1]; s++) {
        const i = s * 4;
        ctx.moveTo(sorted[i], sorted[i + 1]);
        ctx.lineTo(sorted[i + 2], sorted[i + 3]);
      }
      ctx.stroke();
    }
    ctx.globalCompositeOperation = 'source-over';
  }

  private drawWash() {
    this.washDirty = false;
    const ctx = this.washCtx;
    ctx.clearRect(0, 0, this.W, this.H);
    if (!this.field || !this.opts.wash) return;
    const cols = Math.ceil(this.W / WASH_CELL) + 1;
    const rows = Math.ceil(this.H / WASH_CELL) + 1;
    if (this.washBuf.width !== cols || this.washBuf.height !== rows) {
      this.washBuf.width = cols;
      this.washBuf.height = rows;
    }
    const bctx = this.washBuf.getContext('2d')!;
    const img = bctx.createImageData(cols, rows);
    const d = img.data;
    const uv = this.uv;
    const b = this.field.bounds;
    const FEATHER_DEG = 2.4;
    for (let r = 0; r < rows; r++) {
      const lat = this.unprojLat(r * WASH_CELL);
      const eLat = Math.min((lat - b.south) / FEATHER_DEG, (b.north - lat) / FEATHER_DEG);
      for (let c = 0; c < cols; c++) {
        const lon = this.unprojLon(c * WASH_CELL);
        const o = (r * cols + c) * 4;
        if (!this.field.uv(lat, lon, uv)) {
          d[o + 3] = 0;
          continue;
        }
        const edge = Math.max(0, Math.min(1, eLat, (lon - b.west) / FEATHER_DEG, (b.east - lon) / FEATHER_DEG));
        const fade = edge * edge * (3 - 2 * edge);
        const [R, G, B] = speedRGB(Math.hypot(uv[0], uv[1]));
        d[o] = R;
        d[o + 1] = G;
        d[o + 2] = B;
        d[o + 3] = Math.round(150 * fade);
      }
    }
    bctx.putImageData(img, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(this.washBuf, 0, 0, cols, rows, 0, 0, cols * WASH_CELL, rows * WASH_CELL);
  }
}
