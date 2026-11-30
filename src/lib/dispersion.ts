// Particle-size-resolved Lagrangian screening model for the IAAAP lead-azide
// detonation plume. Pure physics: no DOM, no fetch, no regulatory model.
//
// Each particle carries a lead mass from one size bin. It is advected by the
// GFS wind at its height, spreads by a Pasquill-Gifford-style random walk
// driven by its travelled path length, settles at its terminal velocity, and
// is removed by dry deposition (inside the mixed layer only) and below-cloud
// rain scavenging. The ground reflects turbulent eddies; only settling and the
// dry / wet removal terms put mass on it. Particles above a collapsed mixing
// lid stay in the residual layer instead of being reflected into the ground. The result is a sequence
// of hourly snapshots plus a cumulative deposition list.
import type { LevelKey } from './grid';
import { bearingDeg, destination, distanceM, metresPerDegree, wrapLon, type LatLon } from './geo';
import type { TrackPoint } from './trajectory';
import {
  breathingZoneStats,
  estimateReleaseProfile,
  pasquillClass,
  sigmaYForClass,
  sigmaZForClass,
  verticalAdvectionMs,
  type BreathingZoneStats,
  type ReleaseMode,
  type ReleaseProfile,
  type StabilityClass,
} from './plumePhysics';
import { blendAsosCorrection } from './asosWinds';
import { plumeMaterial, type PlumeMaterialId } from './plumeMaterials';

export type ParticleMix = 'fine' | 'mixed' | 'coarse';
export type PlumePhase = 'near-field' | 'airborne' | 'fine-tail';

export const PLUME_PHASE_LABEL: Record<PlumePhase, string> = {
  'near-field': 'NEAR-FIELD DEPOSITION',
  airborne: 'AIRBORNE FINE FRACTION',
  'fine-tail': 'LONG-RANGE FINE TAIL',
};

export interface PlumeModelParams {
  /** Fraction of the lead inventory that becomes airborne. 1 = unmitigated upper bound. */
  airborneFraction: number;
  /** Vent / initial cloud height above ground, metres. */
  releaseHeightM: number;
  /** Assumed particle-size mass distribution. */
  mix: ParticleMix;
  /**
   * How the lead leaves the source (see `estimateReleaseProfile`). Omitted =
   * the legacy fixed 70 / 20 / 10 vent split at release / 150 m / 500 m.
   */
  releaseMode?: ReleaseMode;
  /** Release duration, minutes. 0 (default) = instantaneous puff at the start time. */
  durationMin?: number;
  /**
   * Material / particulate screening profile (see `plumeMaterials.ts`).
   * Omitted = lead (`pb`), whose physics is identical to the legacy model.
   */
  material?: PlumeMaterialId;
}

export const DEFAULT_PLUME_PARAMS: PlumeModelParams = {
  airborneFraction: 1,
  releaseHeightM: 15,
  mix: 'mixed',
  releaseMode: 'blast',
  durationMin: 0,
  material: 'pb',
};

/** Surface-wind correction from live airport observations (see `computeAsosWindBias`). */
export interface AsosBiasInput {
  /** Observed-minus-model eastward bias, m/s. */
  biasU: number;
  /** Observed-minus-model northward bias, m/s. */
  biasV: number;
  /** Stations that contributed; below 2 the correction is not applied. */
  stationCount: number;
  /** Observation time the bias belongs to, epoch ms. */
  nowMs: number;
}

export interface SizeBin {
  diameterUm: number;
  massFraction: number;
}

/**
 * Mass distributions. The mixed case is deliberately broad: open detonation
 * of a bulk primary explosive makes a fine metal aerosol, but soil, sand,
 * water mist and magazine debris coagulate much of it into coarse particles.
 * These are screening assumptions, not measured IAAAP data.
 */
export const SIZE_MIXES: Record<ParticleMix, readonly SizeBin[]> = {
  fine: [
    { diameterUm: 0.5, massFraction: 0.25 },
    { diameterUm: 1.5, massFraction: 0.3 },
    { diameterUm: 4, massFraction: 0.25 },
    { diameterUm: 8, massFraction: 0.15 },
    { diameterUm: 15, massFraction: 0.05 },
  ],
  mixed: [
    { diameterUm: 0.8, massFraction: 0.15 },
    { diameterUm: 2, massFraction: 0.2 },
    { diameterUm: 6, massFraction: 0.25 },
    { diameterUm: 15, massFraction: 0.25 },
    { diameterUm: 40, massFraction: 0.15 },
  ],
  coarse: [
    { diameterUm: 2, massFraction: 0.1 },
    { diameterUm: 6, massFraction: 0.2 },
    { diameterUm: 15, massFraction: 0.3 },
    { diameterUm: 40, massFraction: 0.3 },
    { diameterUm: 80, massFraction: 0.1 },
  ],
};

export interface WindVec {
  u: number;
  v: number;
}

export interface DispersionAnchor {
  /** Observation time the plume must be reconciled with. */
  timeMs: number;
  /**
   * Evidence family (e.g. `radar`, `alert`). Anchors sharing a group share one
   * displacement budget of `maxKm`, so several readings of the same kind can
   * never stack past what a single one of them may move the plume.
   */
  group?: string;
  /** Observed plume centroid at `timeMs`. */
  obs: LatLon;
  /** Share of the observed-minus-model displacement to take, 0..1. */
  weight: number;
  /** Cap on the displacement applied at this anchor, km. */
  maxKm: number;
}

/** What the anchored run did with one anchor, in input order. */
export interface AppliedAnchor {
  timeMs: number;
  /** Displacement applied to the plume, km. */
  km: number;
  /** Direction the plume was moved, degrees clockwise from north. */
  bearing: number;
  /** Model-to-observation distance before weighting, km. */
  obsKm: number;
}

export interface DispersionOptions {
  source: LatLon;
  startMs: number;
  maxHours: number;
  wind: (level: LevelKey, lat: number, lon: number, t: number) => WindVec | null;
  /** Total lead inventory before the airborne fraction is applied, kg. */
  leadMassKg: number;
  params: PlumeModelParams;
  seed?: number;
  particlesPerBin?: number;
  mixingHeightM?: number;
  /** PBL depth (m) at a point and time; falls back to mixingHeightM. */
  mixingHeightAt?: (lat: number, lon: number, t: number) => number | null;
  /** Precipitation rate (mm/h) at a point and time, for below-cloud wet scavenging. */
  precipMmHAt?: (lat: number, lon: number, t: number) => number | null;
  /**
   * Snowfall rate (cm/h of fresh snow) at a point and time. Falling snow
   * sweeps fine aerosol out more efficiently than rain per mm of liquid water
   * (see `SNOW_SCAVENGING_MULT`). Omitted = all precipitation treated as rain.
   */
  snowfallCmHAt?: (lat: number, lon: number, t: number) => number | null;
  /**
   * Last time the wind field actually covers, epoch ms. Hours after it run on
   * the held wind and are flagged `extrapolated` on the track.
   */
  windEndMs?: number;
  /**
   * Observed positions to reconcile with. Each anchor translates the live
   * particles toward the observation and then integration continues from
   * there, so the measured displacement is carried forward by the wind
   * instead of fading out. Empty list = pure model.
   */
  anchors?: DispersionAnchor[];
  /** Ceiling on the cumulative translation applied by all anchors, km. */
  maxShiftKm?: number;
  /**
   * Shortwave radiation (W/m2) and cloud cover (%) at a point and time. When
   * either is supplied the turbulent spread follows the local Pasquill-Gifford
   * class; when both are omitted it stays neutral class D.
   */
  shortwaveWm2At?: (lat: number, lon: number, t: number) => number | null;
  cloudCoverPctAt?: (lat: number, lon: number, t: number) => number | null;
  /** 850 hPa vertical velocity (m/s, positive up) for synoptic rise / subsidence. */
  w850MsAt?: (lat: number, lon: number, t: number) => number | null;
  /** Observed-minus-model surface wind bias from live airport winds. */
  asosBias?: AsosBiasInput | null;
}

export interface DispersionSnapshot {
  hour: number;
  t: number;
  airLat: Float32Array;
  airLon: Float32Array;
  airZ: Float32Array;
  airMassKg: Float32Array;
  airSizeUm: Float32Array;
  airCount: number;
  centroid: LatLon;
  /** Radius containing 90% of the airborne mass, km. */
  p90Km: number;
  maxKm: number;
  airborneKg: number;
  /** Cumulative ground deposition (dry + gravitational + wet), kg. */
  depositedKg: number;
  /** Part of `depositedKg` washed out by precipitation, kg. */
  wetDepositedKg: number;
  /**
   * Part of `wetDepositedKg` scavenged by falling snow (snowfall > 0.05 cm/h at
   * the deposition point), kg. It is trapped in the snowpack until melt.
   */
  snowDepositedKg: number;
  lostKg: number;
  phase: PlumePhase;
  /** Mass-weighted 10th-percentile height of the airborne particles, m (0 when none). */
  p10AltM: number;
  /** Mass-weighted median height of the airborne particles, m (0 when none). */
  medianAltM: number;
  /** Mass-weighted 90th-percentile (ceiling) height of the airborne particles, m (0 when none). */
  p90AltM: number;
  /** Mixing-lid height H at the centroid at this hour, m, or null when unknown. */
  blhM: number | null;
  /** Pasquill-Gifford stability class at the centroid (D when radiation / cloud are unknown). */
  stability?: StabilityClass;
  /** Breathing-zone (0-50 m) air concentration summary. */
  breathing?: BreathingZoneStats;
}

export interface AltitudeBand {
  p10AltM: number;
  medianAltM: number;
  p90AltM: number;
}

/**
 * Mass-weighted height percentiles: sort by height, walk cumulative mass to
 * 10 / 50 / 90% of the total. Zero for every field when no mass is aloft.
 */
export function massWeightedAltitudes(
  zs: ArrayLike<number>,
  masses: ArrayLike<number>,
  count = Math.min(zs.length, masses.length),
): AltitudeBand {
  const items: { z: number; kg: number }[] = [];
  let total = 0;
  for (let k = 0; k < count; k++) {
    const kg = masses[k];
    if (!(kg > 0)) continue;
    items.push({ z: zs[k], kg });
    total += kg;
  }
  if (!(total > 0)) return { p10AltM: 0, medianAltM: 0, p90AltM: 0 };
  items.sort((a, b) => a.z - b.z);
  const targets = [0.1 * total, 0.5 * total, 0.9 * total];
  const out = [0, 0, 0];
  let acc = 0;
  let ti = 0;
  for (const e of items) {
    acc += e.kg;
    while (ti < 3 && acc >= targets[ti] * (1 - 1e-12)) out[ti++] = e.z;
    if (ti >= 3) break;
  }
  const last = items[items.length - 1].z;
  while (ti < 3) out[ti++] = last;
  return { p10AltM: out[0], medianAltM: out[1], p90AltM: out[2] };
}

export interface DepositionEvent {
  hour: number;
  lat: number;
  lon: number;
  massKg: number;
  sizeUm: number;
  /** True when precipitation scavenging removed the particle. */
  wet?: boolean;
  /** True when that wet removal happened in falling snow (held in the snowpack). */
  snow?: boolean;
}

export interface DispersionResult {
  source: LatLon;
  startMs: number;
  maxHours: number;
  leadMassKg: number;
  initialAirborneKg: number;
  retainedKg: number;
  params: PlumeModelParams;
  snapshots: DispersionSnapshot[];
  /** Mass-weighted centroid path, one point per hour. */
  track: TrackPoint[];
  deposition: DepositionEvent[];
  /** One entry per anchor consumed, in input order. */
  anchorsApplied: AppliedAnchor[];
  offGrid: boolean;
  /**
   * First hour at which less than 1% of the airborne mass is still aloft, or
   * null. Depletion is a physical outcome, not a wind-horizon problem, so it is
   * reported here and never folded into `TrackPoint.extrapolated`.
   */
  depletedHour: number | null;
  /** Initial vertical profile when `params.releaseMode` is set; null for the legacy vent split. */
  releaseProfile: ReleaseProfile | null;
}

export interface DepositionCell {
  lat: number;
  lon: number;
  massKg: number;
  areaM2: number;
  loadGm2: number;
}

export interface CloudCell {
  lat: number;
  lon: number;
  massKg: number;
  count: number;
  /**
   * 0..1 mass relative to the heaviest cell, log-scaled over CLOUD_DECADES
   * decades (1 = peak, 0 = 10^-3 of peak or less), for map opacity.
   */
  rel: number;
}

/** Decades below the heaviest airborne cell that the cloud opacity ramp spans. */
export const CLOUD_DECADES = 3;

const G = 9.80665;
const RHO_AIR = 1.2;
const MU_AIR = 1.81e-5;
const LEAD_DENSITY = 11_340;
const HOUR = 3_600_000;
const DEG = Math.PI / 180;

const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x));

/** Shorten a degree offset to at most `maxKm`, keeping its bearing. */
function capShift(dLat: number, dLon: number, lat: number, maxKm: number): { dLat: number; dLon: number } {
  const m = metresPerDegree(lat);
  const km = Math.hypot(dLat * m.mLat, dLon * m.mLon) / 1000;
  if (km <= maxKm || km === 0) return { dLat, dLon };
  const k = maxKm / km;
  return { dLat: dLat * k, dLon: dLon * k };
}

/**
 * Terminal settling velocity (m/s) for a spherical lead particle.
 * Stokes is corrected with Schiller-Naumann drag for the coarse bins.
 */
export function terminalVelocityMs(diameterUm: number, densityKgM3 = LEAD_DENSITY): number {
  const d = Math.max(1e-9, diameterUm * 1e-6);
  let v = (densityKgM3 * d * d * G) / (18 * MU_AIR);
  for (let i = 0; i < 6; i++) {
    const re = Math.max(1e-9, (RHO_AIR * v * d) / MU_AIR);
    const cd = (24 / re) * (1 + 0.15 * Math.pow(re, 0.687));
    v = Math.sqrt((4 * densityKgM3 * d * G) / (3 * RHO_AIR * cd));
  }
  return v;
}

/** Well-mixed dry deposition velocity for the fine bins, m/s. */
function dryDepositionMs(sizeUm: number): number {
  if (sizeUm <= 1) return 0.001;
  if (sizeUm <= 3) return 0.0007;
  if (sizeUm <= 10) return 0.0003;
  return 0;
}

/** Reference surface dry-deposition velocity for a non-settling gas before `dryFactor`, m/s. */
export const GAS_DRY_DEPOSITION_MS = 0.001;
/** Reference below-cloud washout prefactor for a non-settling gas before `wetFactor`, s^-1 at 1 mm/h. */
export const GAS_WET_SCAVENGING_PREFACTOR = 6e-5;

/**
 * Below-cloud scavenging coefficient prefactor, s^-1 at 1 mm/h. The rate is
 * `a * P^0.75` (P in mm/h); fine aerosol sits in the Greenfield gap and is
 * washed out slowest, coarse particles are collected efficiently.
 */
export function wetScavengingPrefactor(sizeUm: number): number {
  if (sizeUm <= 2) return 3e-5;
  if (sizeUm <= 10) return 6e-5;
  return 1.2e-4;
}

/**
 * Per mm of liquid-water equivalent, falling snow collects fine aerosol
 * (0.5-10 um) roughly 2-5x more efficiently than rain: dendritic crystals
 * have a large collecting surface and fall at ~1 m/s instead of ~6 m/s, so
 * each flake sweeps far more air. A mid-range 2.5x is used.
 */
export const SNOW_SCAVENGING_MULT = 2.5;
/** Snowfall above this rate (cm/h) at a wet-deposition point counts as snowpack scavenging. */
export const SNOW_MIN_CM_H = 0.05;

function scavengingRateWithPrefactor(prefactor: number, precipMmH: number, snowCmH: number, wetFactor: number): number {
  const precip = precipMmH > 0 ? precipMmH : 0;
  const snow = snowCmH > 0 ? snowCmH : 0;
  const snowMmH = Math.min(precip > 0 ? precip : snow, snow);
  const rainMmH = Math.max(0, precip - snowMmH);
  const effectiveP = rainMmH + SNOW_SCAVENGING_MULT * snowMmH;
  if (!(effectiveP > WET_MIN_PRECIP_MM_H)) return 0;
  const f = wetFactor > 0 && Number.isFinite(wetFactor) ? wetFactor : 0;
  return prefactor * Math.pow(effectiveP, 0.75) * f;
}

/**
 * Below-cloud wet scavenging rate, s^-1.
 *
 * `precipMmH` is the total precipitation (liquid-equivalent mm/h, GFS
 * includes snow water), `snowCmH` the fresh-snow rate in cm/h. With the
 * standard 10:1 snow-to-liquid ratio 1 cm of snow = 1 mm of water, so the
 * snow's water share is `min(precip, snow)` (or the snow alone when the
 * precipitation field is empty), the rest is rain, and the effective rate is
 * `rain + SNOW_SCAVENGING_MULT * snow`. `wetFactor` scales the result for the
 * material (e.g. soluble gases wash out faster). With no snow and factor 1 it
 * is exactly the legacy rain-only rate.
 */
export function wetScavengingRate(sizeUm: number, precipMmH: number, snowCmH = 0, wetFactor = 1): number {
  return scavengingRateWithPrefactor(wetScavengingPrefactor(sizeUm), precipMmH, snowCmH, wetFactor);
}

/** Uniform below-cloud washout rate for a non-settling gas (no particle diameter), s^-1. */
export function gasWetScavengingRate(precipMmH: number, snowCmH = 0, wetFactor = 1): number {
  return scavengingRateWithPrefactor(GAS_WET_SCAVENGING_PREFACTOR, precipMmH, snowCmH, wetFactor);
}

/** Drizzle below this rate (mm/h) is treated as dry. */
export const WET_MIN_PRECIP_MM_H = 0.05;
/** Scavenging only acts below a nominal cloud base or the mixing lid, whichever is higher, m. */
const WET_CLOUD_BASE_M = 2500;
/**
 * Calm floor on the travel speed that drives the turbulent spread, m/s. The
 * Pasquill-Gifford curves are functions of travel distance and collapse to zero
 * in a dead calm, where real air still meanders and mixes.
 */
const CALM_TRAVEL_MS = 0.5;
/** Weak vertical turbulence kept by particles above a collapsed mixing lid. */
const ALOFT_TURBULENCE = 0.2;
/** Ceiling on particle height (tropopause), m: synoptic ascent cannot launch mass into the stratosphere. */
const MAX_PARTICLE_Z_M = 12_000;
/**
 * Largest share of a particle's height that synoptic subsidence may remove in
 * one step. Vertical motion tapers to 0 at the ground, so it can lower a
 * particle toward the surface but never ground it by itself.
 */
const MAX_SUBSIDENCE_FRACTION = 0.5;
/** Stability is evaluated once per step on this lat/lon cell size, degrees. */
const STABILITY_CELL_DEG = 1;

/** Deterministic 0..1 hash. */
function hash01(n: number): number {
  let x = n | 0;
  x = Math.imul(x ^ (x >>> 16), 0x7feb352d);
  x = Math.imul(x ^ (x >>> 15), 0x846ca68b);
  x ^= x >>> 16;
  return (x >>> 0) / 4294967296;
}
/** Deterministic standard normal, keyed by particle, step and channel. */
function gauss(particle: number, step: number, channel: number): number {
  const a = hash01(particle * 374_761_393 + step * 668_265_263 + channel * 2_246_822_519);
  const b = hash01(particle * 2_246_822_519 + step * 326_648_153 + channel * 374_761_393 + 0x9e3779b9);
  return Math.sqrt(-2 * Math.log(Math.max(1e-12, a))) * Math.cos(2 * Math.PI * b);
}

function mixVec(a: WindVec | null, b: WindVec | null, w: number): WindVec | null {
  if (!a) return b;
  if (!b) return a;
  const t = clamp(w, 0, 1);
  return { u: a.u * (1 - t) + b.u * t, v: a.v * (1 - t) + b.v * t };
}

function windAt(
  sample: DispersionOptions['wind'],
  z: number,
  lat: number,
  lon: number,
  t: number,
): WindVec | null {
  if (z <= 80) {
    const a = sample('10m', lat, lon, t);
    const b = sample('80m', lat, lon, t);
    return mixVec(a, b, (z - 10) / 70);
  }
  if (z <= 1500) {
    const a = sample('80m', lat, lon, t);
    const b = sample('850', lat, lon, t);
    return mixVec(a, b, (z - 80) / 1420);
  }
  if (z <= 5500) {
    const a = sample('850', lat, lon, t);
    const b = sample('500', lat, lon, t);
    return mixVec(a, b, (z - 1500) / 4000);
  }
  const a = sample('500', lat, lon, t);
  const b = sample('250', lat, lon, t);
  return mixVec(a, b, (z - 5500) / 4500);
}

function phaseFor(hour: number): PlumePhase {
  if (hour <= 6) return 'near-field';
  if (hour <= 48) return 'airborne';
  return 'fine-tail';
}

/**
 * Run the particle model. The simulation is deterministic for a given seed.
 * Snapshots are produced at every whole hour from 0 through maxHours.
 */
export function simulateDispersion(opts: DispersionOptions): DispersionResult {
  const {
    source,
    startMs,
    maxHours,
    wind,
    leadMassKg,
    params,
    seed = 0x1aaa,
    particlesPerBin = 600,
    mixingHeightM = 1000,
    mixingHeightAt,
    precipMmHAt,
    snowfallCmHAt,
    windEndMs,
    shortwaveWm2At,
    cloudCoverPctAt,
    w850MsAt,
    asosBias,
  } = opts;
  const bins = SIZE_MIXES[params.mix];
  // Lead (default) keeps the legacy physics exactly: density 11,340 kg/m3, factors 1.
  const mat = plumeMaterial(params.material);
  const perBin = Math.max(1, Math.round(particlesPerBin));
  const n = bins.length * perBin;
  const airborneFraction = clamp(params.airborneFraction, 0, 1);
  const initialAirborneKg = Math.max(0, leadMassKg) * airborneFraction;
  const retainedKg = Math.max(0, leadMassKg) - initialAirborneKg;
  const releaseH = clamp(params.releaseHeightM, 1, 5000);
  const zLevels = [releaseH, Math.max(releaseH, 150), Math.max(releaseH, 500)];
  const durationMin = typeof params.durationMin === 'number' && Number.isFinite(params.durationMin) ? params.durationMin : 0;
  const durationMs = Math.max(0, durationMin) * 60_000;
  const hasStability = !!(shortwaveWm2At || cloudCoverPctAt);
  const bias = asosBias && asosBias.stationCount > 0 ? asosBias : null;

  /** Model wind at a height, nudged toward the airport observations near the surface. */
  const windAtZ = (zM: number, la: number, lo: number, tm: number): WindVec | null => {
    const w = windAt(wind, zM, la, lo, tm);
    return w && bias ? blendAsosCorrection(w, bias, zM, tm, bias.nowMs) : w;
  };

  const classAt = (la: number, lo: number, tm: number): StabilityClass => {
    if (!hasStability) return 'D';
    const w10 = wind('10m', la, lo, tm);
    const speed = w10 ? Math.hypot(w10.u, w10.v) : NaN;
    return pasquillClass(speed, shortwaveWm2At?.(la, lo, tm) ?? null, cloudCoverPctAt?.(la, lo, tm) ?? null);
  };

  // Release profile: blast / fire / vent tiers from the source-term physics,
  // evaluated with the weather at the source when the release starts.
  let releaseProfile: ReleaseProfile | null = null;
  if (params.releaseMode === 'blast' || params.releaseMode === 'fire' || params.releaseMode === 'vent') {
    const baseZ = params.releaseMode === 'blast' ? 10 : Math.max(10, releaseH);
    const w0 = windAtZ(baseZ, source.lat, source.lon, startMs);
    const blh0 = mixingHeightAt ? mixingHeightAt(source.lat, source.lon, startMs) : null;
    releaseProfile = estimateReleaseProfile({
      mode: params.releaseMode,
      releaseHeightM: releaseH,
      windMs: w0 ? Math.hypot(w0.u, w0.v) : 0,
      stability: classAt(source.lat, source.lon, startMs),
      mixingHeightM: blh0 !== null && Number.isFinite(blh0) ? blh0 : mixingHeightM,
      durationMin: durationMs / 60_000,
    });
  }
  const tierCum: { zM: number; cum: number }[] = [];
  if (releaseProfile) {
    let acc = 0;
    for (const tier of releaseProfile.tiers) {
      acc += tier.fraction;
      tierCum.push({ zM: Math.max(1, tier.zM), cum: acc });
    }
  }

  const lat = new Float64Array(n);
  const lon = new Float64Array(n);
  const z = new Float64Array(n);
  const massKg = new Float64Array(n);
  const sizeUm = new Float64Array(n);
  const settleMs = new Float64Array(n);
  const dryMs = new Float64Array(n);
  const lastU = new Float64Array(n);
  const lastV = new Float64Array(n);
  /** Cumulative travel distance, m: drives the turbulent spread. */
  const pathM = new Float64Array(n);
  /** Time each particle leaves the source, epoch ms (all at startMs for a puff). */
  const releaseAt = new Float64Array(n);
  const deposited = new Uint8Array(n);
  const deposition: DepositionEvent[] = [];
  /** Exact time each deposition event happened, epoch ms (parallel to `deposition`). */
  const depositionMs: number[] = [];

  const massPerParticle = bins.map((b) => (initialAirborneKg * b.massFraction) / perBin);
  const gasMassPerParcel = initialAirborneKg / n;

  for (let i = 0; i < n; i++) {
    if (mat.settling) {
      const bin = Math.min(bins.length - 1, Math.floor(i / perBin));
      const size = bins[bin].diameterUm;
      sizeUm[i] = size;
      massKg[i] = massPerParticle[bin];
      settleMs[i] = terminalVelocityMs(size, mat.densityKgM3);
      dryMs[i] = dryDepositionMs(size) * mat.dryFactor;
    } else {
      // Non-settling gas / vapour has no particle diameter: parcels carry equal
      // mass and a uniform surface dry-deposition velocity across all mix modes.
      sizeUm[i] = 0;
      massKg[i] = gasMassPerParcel;
      settleMs[i] = 0;
      dryMs[i] = GAS_DRY_DEPOSITION_MS * mat.dryFactor;
    }
    // A 30 m source patch keeps the initial release from being a single point.
    const dx = gauss(i, -1, 11) * 30;
    const dy = gauss(i, -1, 12) * 30;
    const m = metresPerDegree(source.lat);
    lat[i] = source.lat + dy / m.mLat;
    lon[i] = source.lon + dx / m.mLon;
    const pick = hash01(i * 747_796_405 + 0x9e3779b9);
    if (tierCum.length) {
      // Release-profile tiers: the share of particles in each tier follows its mass fraction.
      let k = 0;
      while (k < tierCum.length - 1 && pick >= tierCum[k].cum) k++;
      z[i] = tierCum[k].zM;
    } else {
      // Legacy vertical vent split: 70% at the vent height, 20% at >=150 m, 10% at >=500 m.
      z[i] = pick < 0.7 ? zLevels[0] : pick < 0.9 ? zLevels[1] : zLevels[2];
    }
    // A sustained release spreads departures evenly over its duration.
    releaseAt[i] = durationMs > 0 ? startMs + hash01(i * 2_891_336_453 + 0x2545f491) * durationMs : startMs;
  }

  let t = startMs;
  let step = 0;
  let depositedKg = 0;
  let wetDepositedKg = 0;
  let snowDepositedKg = 0;
  let offGrid = false;
  let lastCentroid: LatLon = { lat: source.lat, lon: source.lon };
  const snapshots: DispersionSnapshot[] = [];
  /** Per hour: did any particle find wind during that hour's steps? */
  const hourHadWind: boolean[] = [true];

  const deposit = (i: number, hour: number, atMs: number, at: LatLon, wet = false, snow = false) => {
    deposited[i] = 1;
    depositedKg += massKg[i];
    if (wet) wetDepositedKg += massKg[i];
    if (wet && snow) snowDepositedKg += massKg[i];
    const e: DepositionEvent = { hour, lat: at.lat, lon: at.lon, massKg: massKg[i], sizeUm: sizeUm[i], wet };
    if (wet && snow) e.snow = true;
    deposition.push(e);
    depositionMs.push(atMs);
  };

  // Anchors arrive sorted by time; `cumLat/cumLon` bound the total translation
  // so a run of observations cannot walk the plume off its own physics.
  const anchors = (opts.anchors ?? []).slice().sort((a, b) => a.timeMs - b.timeMs);
  const maxShiftKm = Math.max(0, opts.maxShiftKm ?? 150);
  const anchorsApplied: AppliedAnchor[] = [];
  let nextAnchor = 0;
  let cumLat = 0;
  let cumLon = 0;
  /**
   * Start of the current error-growth window: the release, then the time of
   * the latest earlier anchor. The model error is zero at the known source
   * (or right after an observation restart) and grows with travel time.
   */
  let rampFromMs = startMs;
  let lastAnchorMs = startMs;
  /** Translation already taken per evidence group, degrees. */
  const groupShift = new Map<string, { dLat: number; dLon: number }>();
  /** Cumulative anchor translation at each snapshot hour, so drift velocity can exclude it. */
  const shiftAtSnap: { dLat: number; dLon: number }[] = [];

  const liveCentroid = (): LatLon => {
    let mass = 0;
    let wLat = 0;
    let wLon = 0;
    for (let i = 0; i < n; i++) {
      if (deposited[i]) continue;
      mass += massKg[i];
      wLat += lat[i] * massKg[i];
      wLon += lon[i] * massKg[i];
    }
    return mass > 0 ? { lat: wLat / mass, lon: wLon / mass } : lastCentroid;
  };

  /** Move the plume toward every observation due at or before `upToMs`. */
  const applyAnchors = (upToMs: number) => {
    while (nextAnchor < anchors.length && anchors[nextAnchor].timeMs <= upToMs) {
      const a = anchors[nextAnchor++];
      if (a.timeMs > lastAnchorMs) {
        rampFromMs = lastAnchorMs;
        lastAnchorMs = a.timeMs;
      }
      const c = liveCentroid();
      const m = metresPerDegree(c.lat);
      const obsKm = distanceM(c, a.obs) / 1000;
      const cap = Math.max(0, a.maxKm);
      let wanted = capShift(
        (a.obs.lat - c.lat) * a.weight,
        wrapLon(a.obs.lon - c.lon) * a.weight,
        c.lat,
        cap,
      );
      // Same-kind evidence shares one budget: the group total stays within a
      // single anchor's cap however many readings of that kind arrive.
      const prior = a.group !== undefined ? groupShift.get(a.group) : undefined;
      if (prior) {
        const g = capShift(prior.dLat + wanted.dLat, prior.dLon + wanted.dLon, c.lat, cap);
        wanted = { dLat: g.dLat - prior.dLat, dLon: g.dLon - prior.dLon };
      }
      const total = capShift(cumLat + wanted.dLat, cumLon + wanted.dLon, c.lat, maxShiftKm);
      const dLat = total.dLat - cumLat;
      const dLon = total.dLon - cumLon;
      const km = Math.hypot(dLat * m.mLat, dLon * m.mLon) / 1000;
      if (km > 0) {
        for (let i = 0; i < n; i++) {
          // Mass still waiting at the source has not met the observed air yet.
          if (deposited[i] || releaseAt[i] > a.timeMs) continue;
          lat[i] += dLat;
          lon[i] = wrapLon(lon[i] + dLon);
        }
        // Fallout already on the ground was laid by the air we just moved, but
        // that air only carried part of the error when it dropped it: the
        // shift ramps linearly from 0 at the start of the error window (the
        // source pin, or the previous anchor) to 100% at this observation, so
        // near-source debris stays attached to the source.
        const span = a.timeMs - rampFromMs;
        for (let k = 0; k < deposition.length; k++) {
          const tE = depositionMs[k];
          if (tE > a.timeMs || tE <= rampFromMs) continue;
          const f = span > 0 ? clamp((tE - rampFromMs) / span, 0, 1) : 1;
          const e = deposition[k];
          e.lat += dLat * f;
          e.lon = wrapLon(e.lon + dLon * f);
        }
        cumLat += dLat;
        cumLon += dLon;
        if (a.group !== undefined) {
          groupShift.set(a.group, { dLat: (prior?.dLat ?? 0) + dLat, dLon: (prior?.dLon ?? 0) + dLon });
        }
      }
      anchorsApplied.push({
        timeMs: a.timeMs,
        km,
        bearing: km > 0 ? (((Math.atan2(dLon * m.mLon, dLat * m.mLat) * 180) / Math.PI) % 360 + 360) % 360 : 0,
        obsKm,
      });
    }
  };

  const snapshot = (hour: number, atMs: number): DispersionSnapshot => {
    let count = 0;
    let airborne = 0;
    let wLat = 0;
    let wLon = 0;
    const idx: number[] = [];
    for (let i = 0; i < n; i++) {
      if (deposited[i]) continue;
      count++;
      airborne += massKg[i];
      wLat += lat[i] * massKg[i];
      wLon += lon[i] * massKg[i];
      idx.push(i);
    }
    const centroid =
      airborne > 0 ? { lat: wLat / airborne, lon: wLon / airborne } : lastCentroid;
    lastCentroid = centroid;
    // P90 is a mass radius: walk outward from the centroid until 90% of the
    // airborne mass is enclosed (particles in different bins carry different mass).
    const byDist = idx
      .map((i) => ({ d: distanceM(centroid, { lat: lat[i], lon: lon[i] }) / 1000, kg: massKg[i] }))
      .sort((a, b) => a.d - b.d);
    let p90 = 0;
    let acc = 0;
    for (const e of byDist) {
      acc += e.kg;
      p90 = e.d;
      if (acc >= 0.9 * airborne) break;
    }
    let maxKm = 0;
    for (const i of idx) maxKm = Math.max(maxKm, distanceM(source, { lat: lat[i], lon: lon[i] }) / 1000);
    const outLat = new Float32Array(count);
    const outLon = new Float32Array(count);
    const outZ = new Float32Array(count);
    const outMass = new Float32Array(count);
    const outSize = new Float32Array(count);
    for (let k = 0; k < count; k++) {
      const i = idx[k];
      outLat[k] = lat[i];
      outLon[k] = lon[i];
      outZ[k] = z[i];
      outMass[k] = massKg[i];
      outSize[k] = sizeUm[i];
    }
    shiftAtSnap[hour] = { dLat: cumLat, dLon: cumLon };
    const alt = massWeightedAltitudes(outZ, outMass, count);
    const blhRaw = mixingHeightAt ? mixingHeightAt(centroid.lat, centroid.lon, atMs) : null;
    const blhM = blhRaw !== null && Number.isFinite(blhRaw) ? blhRaw : Number.isFinite(mixingHeightM) ? mixingHeightM : null;
    const breathing = breathingZoneStats({ airLat: outLat, airLon: outLon, airZ: outZ, airMassKg: outMass, airCount: count });
    return {
      hour,
      t: atMs,
      airLat: outLat,
      airLon: outLon,
      airZ: outZ,
      airMassKg: outMass,
      airSizeUm: outSize,
      airCount: count,
      centroid,
      p90Km: p90,
      maxKm,
      airborneKg: airborne,
      depositedKg,
      wetDepositedKg,
      snowDepositedKg,
      lostKg: Math.max(0, initialAirborneKg - airborne - depositedKg),
      phase: phaseFor(hour),
      ...alt,
      blhM,
      stability: classAt(centroid.lat, centroid.lon, atMs),
      breathing,
    };
  };

  applyAnchors(startMs);
  snapshots.push(snapshot(0, startMs));

  for (let hour = 1; hour <= maxHours; hour++) {
    const target = startMs + hour * HOUR;
    let windSamples = 0;
    let windHits = 0;
    while (t < target - 1) {
      applyAnchors(t);
      const dtMs = Math.min(
        t < startMs + 12 * HOUR ? 10 * 60_000 : t < startMs + 48 * HOUR ? 30 * 60_000 : 60 * 60_000,
        target - t,
      );
      const dt = dtMs / 1000;
      step++;
      /** Stability class per ~1 deg cell for this step (synoptic-scale field). */
      const stepClass = new Map<number, StabilityClass>();
      const classHere = (la: number, lo: number): StabilityClass => {
        if (!hasStability) return 'D';
        const key = Math.floor((la + 90) / STABILITY_CELL_DEG) * 1000 + Math.floor((lo + 180) / STABILITY_CELL_DEG);
        let c = stepClass.get(key);
        if (c === undefined) {
          c = classAt(la, lo, t);
          stepClass.set(key, c);
        }
        return c;
      };
      for (let i = 0; i < n; i++) {
        if (deposited[i]) continue;
        // Not yet released: waits at the source, airborne but not advected.
        if (releaseAt[i] > t) continue;
        const here = { lat: lat[i], lon: lon[i] };
        const w0 = windAtZ(z[i], here.lat, here.lon, t);
        windSamples++;
        if (w0) windHits++;
        else offGrid = true;
        const u0 = w0 ? w0.u : lastU[i];
        const v0 = w0 ? w0.v : lastV[i];
        if (w0) {
          lastU[i] = w0.u;
          lastV[i] = w0.v;
        }
        const s0 = Math.hypot(u0, v0);
        const half = s0 > 1e-9 ? destination(here, Math.atan2(u0, v0) / DEG, (s0 * dt) / 2) : here;
        const w1 = windAtZ(z[i], half.lat, half.lon, t + dtMs / 2) ?? { u: u0, v: v0 };
        const s1 = Math.hypot(w1.u, w1.v);
        const next = s1 > 1e-9 ? destination(here, Math.atan2(w1.u, w1.v) / DEG, s1 * dt) : here;

        const blh = mixingHeightAt ? mixingHeightAt(here.lat, here.lon, t) : null;
        const H = clamp(blh ?? mixingHeightM, 50, 4000);
        // Spread grows with the distance actually travelled, not the radial
        // distance from the source, so a plume whose wind curves back toward
        // the source keeps diffusing instead of freezing.
        const x0 = pathM[i];
        const x1 = x0 + Math.max(s1, CALM_TRAVEL_MS) * dt;
        pathM[i] = x1;
        // Pasquill-Gifford class of the air the particle is in (D when unknown).
        const cls = classHere(here.lat, here.lon);
        const sy0 = sigmaYForClass(x0, cls);
        const sy1 = sigmaYForClass(x1, cls);
        const sz0 = sigmaZForClass(x0, cls, H);
        const sz1 = sigmaZForClass(x1, cls, H);
        const dsy = Math.sqrt(Math.max(0, sy1 * sy1 - sy0 * sy0));
        const dsz = Math.sqrt(Math.max(0, sz1 * sz1 - sz0 * sz0));
        const m = metresPerDegree(next.lat);
        const jitterE = gauss(i, step, 1) * dsy;
        const jitterN = gauss(i, step, 2) * dsy;
        const nextLon = next.lon + jitterE / m.mLon;
        const nextLat = clamp(next.lat + jitterN / m.mLat, -89.9, 89.9);
        const at = { lat: nextLat, lon: ((nextLon + 540) % 360) - 180 };

        const zPrev = z[i];
        // Synoptic rise / subsidence (tapered to 0 at the ground). Subsidence
        // may lower a particle but never by more than half its height per
        // step, so vertical motion alone can never ground it.
        let dzAdv = 0;
        if (w850MsAt) {
          const wz = verticalAdvectionMs(zPrev, w850MsAt(here.lat, here.lon, t)) * dt;
          dzAdv = Math.max(wz, -MAX_SUBSIDENCE_FRACTION * zPrev);
        }
        // Turbulent + synoptic displacement first. The ground is a reflecting
        // boundary for eddies (air cannot blow into solid earth), as in
        // HYSPLIT / FLEXPART: a downward kick past z = 0 bounces back up.
        // Only gravitational settling below and the dry / wet removal terms
        // further down may put mass on the ground, so a zero-settling gas is
        // never "slammed" into the surface by turbulence alone.
        const turb = (zPrev <= H ? 1 : ALOFT_TURBULENCE) * gauss(i, step, 3) * dsz;
        let zNext = zPrev + dzAdv + turb;
        if (zNext < 0) zNext = -zNext;
        if (!mat.settling && zNext === 0) zNext = 1e-3;
        // Inside the mixed layer the lid reflects a particle back into [1, H].
        // Aloft in the residual layer above a collapsed (e.g. nocturnal) PBL it
        // only mixes weakly, and is re-entrained once the mixed layer grows back.
        if (zPrev <= H && zNext > H) zNext = Math.max(1, H - Math.min(zNext - H, H * 0.5));
        z[i] = zNext - settleMs[i] * dt;
        if (z[i] > MAX_PARTICLE_Z_M) z[i] = MAX_PARTICLE_Z_M;
        lat[i] = at.lat;
        lon[i] = at.lon;
        // Gravitational settling carried the particle through the ground.
        if (mat.settling && z[i] <= 0) {
          z[i] = 0;
          deposit(i, hour, t + dtMs, at);
          continue;
        }
        if (precipMmHAt && z[i] <= Math.max(H, WET_CLOUD_BASE_M)) {
          const snowCmH = snowfallCmHAt ? (snowfallCmHAt(here.lat, here.lon, t) ?? 0) : 0;
          const precipMmH = precipMmHAt(here.lat, here.lon, t) ?? 0;
          const lambda = mat.settling
            ? wetScavengingRate(sizeUm[i], precipMmH, snowCmH, mat.wetFactor)
            : gasWetScavengingRate(precipMmH, snowCmH, mat.wetFactor);
          if (lambda > 0 && hash01(i * 2_654_435_761 + step * 40_503 + seed * 97 + 0x5bd1e995) < 1 - Math.exp(-lambda * dt)) {
            deposit(i, hour, t + dtMs, at, true, snowCmH > SNOW_MIN_CM_H);
            continue;
          }
        }
        // Surface dry deposition only reaches particles inside the mixed layer.
        if (
          dryMs[i] > 0 &&
          z[i] <= H &&
          hash01(i * 1_103_515_245 + step * 12_345 + seed) < 1 - Math.exp((-dryMs[i] * dt) / H)
        ) {
          deposit(i, hour, t + dtMs, at);
        }
      }
      t += dtMs;
    }
    hourHadWind[hour] = windSamples === 0 || windHits > 0;
    applyAnchors(target);
    snapshots.push(snapshot(hour, target));
  }

  // Central differences of the centroid path, minus any anchor translation in
  // the same interval: an observation restart is a correction, not motion, so
  // the HUD drift speed and arrow follow the wind-carried part of the track.
  const track: TrackPoint[] = snapshots.map((s, i) => {
    const ia = Math.max(0, i - 1);
    const ib = Math.min(snapshots.length - 1, i + 1);
    const prev = snapshots[ia].centroid;
    const pb = snapshots[ib].centroid;
    const sa = shiftAtSnap[snapshots[ia].hour] ?? { dLat: 0, dLon: 0 };
    const sb = shiftAtSnap[snapshots[ib].hour] ?? { dLat: 0, dLon: 0 };
    const next = { lat: pb.lat - (sb.dLat - sa.dLat), lon: wrapLon(pb.lon - (sb.dLon - sa.dLon)) };
    const dt = Math.max(1, (snapshots[ib].t - snapshots[ia].t) / 1000);
    const d = distanceM(prev, next);
    const heading = d > 1 ? bearingDeg(prev, next) : 0;
    const speed = d / dt;
    return {
      ...s.centroid,
      t: s.t,
      leadH: s.hour,
      u: speed * Math.sin(heading * DEG),
      v: speed * Math.cos(heading * DEG),
      speedMs: speed,
      headingDeg: heading,
      // Only a missing wind field makes a point an extrapolation. A depleted
      // cloud is a physical outcome, reported separately via `depletedHour`.
      extrapolated: (windEndMs !== undefined && s.t > windEndMs) || hourHadWind[s.hour] === false,
    };
  });

  const depleted = snapshots.find((s) => s.hour > 0 && s.airborneKg < initialAirborneKg * 0.01);

  return {
    source,
    startMs,
    maxHours,
    leadMassKg,
    initialAirborneKg,
    retainedKg,
    params,
    snapshots,
    track,
    deposition,
    anchorsApplied,
    offGrid,
    depletedHour: depleted ? depleted.hour : null,
    releaseProfile,
  };
}

/** Cumulative deposition aggregated into latitude/longitude cells. */
export function depositionCells(
  result: Pick<DispersionResult, 'deposition'>,
  hour: number,
  cellDeg = 0.1,
): DepositionCell[] {
  const cells = new Map<string, { lat: number; lon: number; massKg: number }>();
  for (const e of result.deposition) {
    if (e.hour > hour) continue;
    const i = Math.floor((e.lat + 90) / cellDeg);
    const j = Math.floor((e.lon + 180) / cellDeg);
    const key = `${i}:${j}`;
    const cur = cells.get(key);
    if (cur) cur.massKg += e.massKg;
    else {
      cells.set(key, {
        lat: (i + 0.5) * cellDeg - 90,
        lon: (j + 0.5) * cellDeg - 180,
        massKg: e.massKg,
      });
    }
  }
  const out: DepositionCell[] = [];
  for (const c of cells.values()) {
    const mLat = cellDeg * 111_320;
    const mLon = cellDeg * 111_320 * Math.cos((c.lat * Math.PI) / 180);
    const areaM2 = Math.max(1, mLat * mLon);
    out.push({ ...c, areaM2, loadGm2: (c.massKg * 1000) / areaM2 });
  }
  return out.sort((a, b) => b.massKg - a.massKg);
}

/** Airborne mass aggregated into map cells for the cloud layer, heaviest first. */
export function cloudCells(snapshot: DispersionSnapshot, cellDeg = 0.1): CloudCell[] {
  const cells = new Map<string, { lat: number; lon: number; massKg: number; count: number }>();
  for (let k = 0; k < snapshot.airCount; k++) {
    const la = snapshot.airLat[k];
    const lo = snapshot.airLon[k];
    const i = Math.floor((la + 90) / cellDeg);
    const j = Math.floor((lo + 180) / cellDeg);
    const key = `${i}:${j}`;
    const cur = cells.get(key);
    if (cur) {
      cur.massKg += snapshot.airMassKg[k];
      cur.count++;
    } else {
      cells.set(key, {
        lat: (i + 0.5) * cellDeg - 90,
        lon: (j + 0.5) * cellDeg - 180,
        massKg: snapshot.airMassKg[k],
        count: 1,
      });
    }
  }
  const list = [...cells.values()];
  const max = list.reduce((m, c) => Math.max(m, c.massKg), 0);
  return list
    .map((c) => ({
      ...c,
      // Unit-free: the ratio to the peak, not log10(1 + kg), so a 100 kg DU
      // screen and a 3,066 kg Pb run get the same contrast for the same shape.
      rel: max > 0 && c.massKg > 0 ? clamp(1 + Math.log10(c.massKg / max) / CLOUD_DECADES, 0, 1) : 0,
    }))
    .sort((a, b) => b.massKg - a.massKg);
}

/** Largest deposition load in a cell, g/m2. */
export function maxDepositionLoad(cells: readonly DepositionCell[]): number {
  return cells.reduce((m, c) => Math.max(m, c.loadGm2), 0);
}
