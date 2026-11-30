// Source-term and boundary-layer physics for the IAAAP plume model.
// Pure functions: no DOM, no fetch. Screening-grade parameterisations, not a
// regulatory dispersion model.
//
// - Release profiles: how high the lead cloud starts for an open detonation
//   ('blast'), a sustained fire ('fire') or a fixed vent ('vent').
// - Pasquill-Gifford stability from wind, sunshine and cloud cover, with the
//   Briggs open-country sigma-y / sigma-z curves for each class.
// - Synoptic vertical air motion tapered to zero at the ground.
// - Breathing-zone (near-ground) air concentration in ug/m3 against the
//   EPA lead NAAQS.
import { metresPerDegree, type LatLon } from './geo';

/** Pasquill-Gifford stability class. A = very unstable ... F = moderately stable. */
export type StabilityClass = 'A' | 'B' | 'C' | 'D' | 'E' | 'F';

/** Every stability class, most unstable first. */
export const STABILITY_CLASSES: readonly StabilityClass[] = ['A', 'B', 'C', 'D', 'E', 'F'];

/** How the lead leaves the source. */
export type ReleaseMode = 'blast' | 'fire' | 'vent';

/** Default bulk explosive mass for the blast mode, kg (~9,500 lb lead azide). */
export const DEFAULT_EXPLOSIVE_KG = 4309;
/** Default TNT-equivalence factor for lead azide (mass basis). */
export const DEFAULT_TNT_EQUIVALENT = 0.4;
/** Default convective heat release for the fire mode, MW. */
export const DEFAULT_FIRE_HEAT_MW = 20;

/** Default release duration per mode, minutes. */
export const DEFAULT_RELEASE_DURATION_MIN: Record<ReleaseMode, number> = {
  blast: 1,
  fire: 60,
  vent: 30,
};

/** Hard bounds on the blast cloud cap, m. */
export const BLAST_CAP_MIN_M = 30;
export const BLAST_CAP_MAX_M = 1500;

/**
 * Cloud-rise multiplier by stability: unstable air lets the hot cloud climb
 * further, a stable inversion stops it early.
 */
export const BLAST_STABILITY_FACTOR: Record<StabilityClass, number> = {
  A: 1.25,
  B: 1.15,
  C: 1.05,
  D: 1.0,
  E: 0.85,
  F: 0.72,
};

/**
 * Static-stability parameter s = (g / T) * dtheta/dz, s^-2, used by the Briggs
 * stable plume-rise formula. E ~ 0.02 K/m and F ~ 0.035 K/m at T = 293 K.
 */
export const BRIGGS_STABLE_S: Record<'E' | 'F', number> = {
  E: (9.81 / 293) * 0.02,
  F: (9.81 / 293) * 0.035,
};

/** Inputs to {@link estimateReleaseProfile}. */
export interface ReleaseInput {
  mode: ReleaseMode;
  /** Vent / fire base height above ground, m. The blast mode starts at the ground. */
  releaseHeightM: number;
  /** Bulk explosive mass, kg (blast only). Default {@link DEFAULT_EXPLOSIVE_KG}. */
  explosiveKg?: number;
  /** TNT-equivalence factor of the explosive (blast only). Default {@link DEFAULT_TNT_EQUIVALENT}. */
  tntEquivalent?: number;
  /** Convective heat release, MW (fire only). Default {@link DEFAULT_FIRE_HEAT_MW}. */
  heatMw?: number;
  /** Wind speed at the release, m/s. */
  windMs: number;
  stability: StabilityClass;
  /** Mixing-layer (PBL) depth, m. Non-finite or <= 0 means unknown: no lid is applied. */
  mixingHeightM: number;
  /** Release duration, minutes. Defaults per mode ({@link DEFAULT_RELEASE_DURATION_MIN}). */
  durationMin?: number;
}

/** One height band of the initial cloud and the share of mass it holds. */
export interface ReleaseTier {
  /** Height above ground, m. */
  zM: number;
  /** Share of released mass, 0..1. All tiers of a profile sum to 1. */
  fraction: number;
}

/** Initial vertical distribution of the released mass. */
export interface ReleaseProfile {
  mode: ReleaseMode;
  /** Highest tier height (stabilised cloud cap / plume centreline top), m. */
  capM: number;
  /** Lowest tier height, m. */
  baseM: number;
  /** Mass-weighted median starting height across the tiers, m. */
  medianStartM: number;
  /** Release duration, minutes. */
  durationMin: number;
  /** Height bands, lowest first. Fractions sum to 1. */
  tiers: ReleaseTier[];
  /** One-line human-readable description. */
  summary: string;
}

function finiteOr(x: number | null | undefined, fallback: number): number {
  return typeof x === 'number' && Number.isFinite(x) ? x : fallback;
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

/** Mixing depth when it is known (finite and > 0), otherwise null. */
function knownLid(mixingHeightM: number): number | null {
  return Number.isFinite(mixingHeightM) && mixingHeightM > 0 ? mixingHeightM : null;
}

/** Mass-weighted median height of a tier list sorted lowest first. */
function tierMedian(tiers: readonly ReleaseTier[]): number {
  let acc = 0;
  for (const t of tiers) {
    acc += t.fraction;
    if (acc >= 0.5 - 1e-12) return t.zM;
  }
  return tiers.length ? tiers[tiers.length - 1].zM : 0;
}

/** Sort lowest first and renormalise the fractions so they sum to exactly 1. */
function finishTiers(tiers: ReleaseTier[]): ReleaseTier[] {
  const sorted = [...tiers].sort((a, b) => a.zM - b.zM);
  const total = sorted.reduce((s, t) => s + t.fraction, 0);
  return sorted.map((t) => ({ zM: t.zM, fraction: total > 0 ? t.fraction / total : 1 / sorted.length }));
}

/**
 * Smooth minimum of `raw` and `lid` (p-norm, p = 4): almost `raw` well below
 * the lid, approaches the lid asymptotically, never exceeds it.
 */
function softCap(raw: number, lid: number): number {
  if (!(raw > 0)) return 0;
  const p = 4;
  return (raw * lid) / Math.pow(raw ** p + lid ** p, 1 / p);
}

/** Pounds per kilogram, for the Church (1969) imperial-unit scaling. */
export const LB_PER_KG = 2.20462;

/**
 * Stabilised cap height of an open-detonation thermal cloud, m.
 *
 * Church (1969) / Sandia empirical open-detonation scaling
 * `76 * W^(1/4)` m for W pounds of TNT equivalent in neutral light wind
 * (~600 m for the 3,800 lb TNT-eq lead-azide default), reduced by crosswind
 * bending `1 / max(1, u/3)^0.35`, scaled by stability
 * ({@link BLAST_STABILITY_FACTOR}), limited to `max(1.15 * mixing depth, 300 m)`
 * and bounded to [30, 1500] m.
 */
export function blastCapHeightM(
  explosiveKg: number,
  tntEquivalent: number,
  windMs: number,
  stability: StabilityClass,
  mixingHeightM: number,
): number {
  const wTntLb = Math.max(0, finiteOr(explosiveKg, 0) * finiteOr(tntEquivalent, 0)) * LB_PER_KG;
  const u = Math.max(0, finiteOr(windMs, 0));
  let cap = 76 * Math.pow(wTntLb, 0.25);
  cap /= Math.pow(Math.max(1, u / 3), 0.35);
  cap *= BLAST_STABILITY_FACTOR[stability] ?? 1;
  const lid = knownLid(mixingHeightM);
  if (lid !== null) cap = Math.min(cap, Math.max(lid * 1.15, 300));
  return clamp(cap, BLAST_CAP_MIN_M, BLAST_CAP_MAX_M);
}

/**
 * Briggs buoyant plume rise above the source for a sustained fire, m.
 *
 * Buoyancy flux `F = 8.9 * Q` (m^4/s^3, Q in MW). Neutral / unstable (A-D):
 * final rise `1.6 F^(1/3) x_f^(2/3) / u` with the Briggs distance to final
 * rise `x_f = 49 F^(5/8)` (F < 55) or `119 F^(2/5)` (F >= 55). Stable (E, F):
 * `2.6 (F / (u s))^(1/3)` with s from {@link BRIGGS_STABLE_S}. Wind is
 * floored at 1 m/s so calm air cannot give an infinite rise.
 */
export function briggsFireRiseM(heatMw: number, windMs: number, stability: StabilityClass): number {
  const q = Math.max(0, finiteOr(heatMw, 0));
  if (q === 0) return 0;
  const fb = 8.9 * q;
  const u = Math.max(1, finiteOr(windMs, 1));
  if (stability === 'E' || stability === 'F') {
    return 2.6 * Math.cbrt(fb / (u * BRIGGS_STABLE_S[stability]));
  }
  const xf = fb < 55 ? 49 * Math.pow(fb, 5 / 8) : 119 * Math.pow(fb, 2 / 5);
  return (1.6 * Math.cbrt(fb) * Math.pow(xf, 2 / 3)) / u;
}

function fmtM(m: number): string {
  return `${Math.round(m)} m`;
}

/**
 * Initial vertical distribution of the released lead for a release mode.
 *
 * - `blast`: ground-level open detonation. Cap from {@link blastCapHeightM};
 *   mass split 25% near-ground stem at `max(15, 0.2 cap)`, 35% mid-stem at
 *   `0.55 cap`, 40% stabilised cap at `cap`.
 * - `fire`: continuous buoyant plume from `releaseHeightM`. Total height
 *   `release + Briggs rise`, softly capped by the mixing depth (never below
 *   the release height); 20% / 30% / 50% at 40% / 70% / 100% of the rise.
 * - `vent`: fixed vent height with a tight spread `d = max(2 m, 10%)`:
 *   25% at `h - d`, 50% at `h`, 25% at `h + d`. No hidden plume rise.
 *
 * Tier fractions always sum to 1, tiers are sorted lowest first, and every
 * height is >= 0.
 */
export function estimateReleaseProfile(input: ReleaseInput): ReleaseProfile {
  const mode = input.mode;
  const releaseH = Math.max(0, finiteOr(input.releaseHeightM, 0));
  const windMs = Math.max(0, finiteOr(input.windMs, 0));
  const stability = input.stability;
  const durationMin = Math.max(0, finiteOr(input.durationMin, DEFAULT_RELEASE_DURATION_MIN[mode]));
  let tiers: ReleaseTier[];
  let summary: string;

  if (mode === 'blast') {
    const kg = finiteOr(input.explosiveKg, DEFAULT_EXPLOSIVE_KG);
    const eq = finiteOr(input.tntEquivalent, DEFAULT_TNT_EQUIVALENT);
    const cap = blastCapHeightM(kg, eq, windMs, stability, input.mixingHeightM);
    tiers = finishTiers([
      { zM: Math.max(15, cap * 0.2), fraction: 0.25 },
      { zM: cap * 0.55, fraction: 0.35 },
      { zM: cap, fraction: 0.4 },
    ]);
    const tnt = (Math.max(0, kg * eq) / 1000).toFixed(2);
    const tntLb = Math.round(Math.max(0, kg * eq) * LB_PER_KG).toLocaleString('en-US');
    summary =
      `Open detonation ~${tnt} t TNT-eq (${tntLb} lb): cloud cap ${fmtM(cap)}, stem ${fmtM(tiers[0].zM)}-${fmtM(tiers[1].zM)} ` +
      `(class ${stability}, ${windMs.toFixed(1)} m/s)`;
  } else if (mode === 'fire') {
    const heatMw = finiteOr(input.heatMw, DEFAULT_FIRE_HEAT_MW);
    const rise = briggsFireRiseM(heatMw, windMs, stability);
    const rawTop = releaseH + rise;
    const lid = knownLid(input.mixingHeightM);
    const top = lid !== null && lid > releaseH ? Math.max(releaseH, softCap(rawTop, lid)) : rawTop;
    const eff = Math.max(0, top - releaseH);
    tiers = finishTiers([
      { zM: releaseH + 0.4 * eff, fraction: 0.2 },
      { zM: releaseH + 0.7 * eff, fraction: 0.3 },
      { zM: releaseH + eff, fraction: 0.5 },
    ]);
    summary =
      `Fire ${Math.max(0, heatMw).toFixed(0)} MW: Briggs rise ${fmtM(eff)} to ${fmtM(top)} ` +
      `(class ${stability}, ${windMs.toFixed(1)} m/s, ${durationMin.toFixed(0)} min)`;
  } else {
    const d = Math.max(2, releaseH * 0.1);
    tiers = finishTiers([
      { zM: Math.max(0, releaseH - d), fraction: 0.25 },
      { zM: releaseH, fraction: 0.5 },
      { zM: releaseH + d, fraction: 0.25 },
    ]);
    summary = `Vent at ${fmtM(releaseH)} (+/- ${fmtM(d)}, ${durationMin.toFixed(0)} min)`;
  }

  return {
    mode,
    capM: tiers[tiers.length - 1].zM,
    baseM: tiers[0].zM,
    medianStartM: tierMedian(tiers),
    durationMin,
    tiers,
    summary,
  };
}

/** Daytime insolation threshold, W/m2. Shortwave at or below this is night. */
export const NIGHT_SHORTWAVE_WM2 = 20;

const DAY_TABLE: Record<'strong' | 'moderate' | 'slight', readonly StabilityClass[]> = {
  // wind bands:  <2   2-3  3-5  5-6  >6 m/s
  strong: ['A', 'B', 'B', 'C', 'C'],
  moderate: ['B', 'B', 'C', 'D', 'D'],
  slight: ['B', 'C', 'C', 'D', 'D'],
};

function windBand(u: number): number {
  if (u < 2) return 0;
  if (u < 3) return 1;
  if (u < 5) return 2;
  if (u <= 6) return 3;
  return 4;
}

/**
 * Pasquill-Gifford stability class (Pasquill-Turner screening table).
 *
 * Daytime (shortwave > 20 W/m2): insolation strong (>= 600), moderate
 * (>= 300) or slight against the 10 m wind bands < 2, 2-3, 3-5, 5-6, > 6 m/s.
 * Transitional table entries (A-B, B-C, C-D) resolve to the more neutral
 * class:
 *
 * | wind     | strong | moderate | slight |
 * | -------- | ------ | -------- | ------ |
 * | < 2      | A      | B (A-B)  | B      |
 * | 2-3      | B (A-B)| B        | C      |
 * | 3-5      | B      | C (B-C)  | C      |
 * | 5-6      | C      | D (C-D)  | D      |
 * | > 6      | C      | D        | D      |
 *
 * Night (shortwave <= 20 W/m2, or shortwave unknown while cloud cover is
 * known): overcast (>= 80%) is D; partly cloudy (>= 50%) is E below 5 m/s
 * and D above; clear / mostly clear (< 50%) is F below 3 m/s, E for 3-5 m/s
 * and D at 5 m/s or more. Unknown cloud at night is treated as partly
 * cloudy. When both shortwave and cloud are missing, or the wind is not a
 * number, the result is the neutral class D.
 */
export function pasquillClass(
  wind10mMs: number,
  shortwaveWm2: number | null,
  cloudCoverPct: number | null,
): StabilityClass {
  if (!Number.isFinite(wind10mMs)) return 'D';
  const u = Math.abs(wind10mMs);
  const sw = typeof shortwaveWm2 === 'number' && Number.isFinite(shortwaveWm2) ? shortwaveWm2 : null;
  const cc = typeof cloudCoverPct === 'number' && Number.isFinite(cloudCoverPct) ? cloudCoverPct : null;
  if (sw === null && cc === null) return 'D';

  if (sw !== null && sw > NIGHT_SHORTWAVE_WM2) {
    const level = sw >= 600 ? 'strong' : sw >= 300 ? 'moderate' : 'slight';
    return DAY_TABLE[level][windBand(u)];
  }

  const cloud = cc ?? 50;
  if (cloud >= 80) return 'D';
  if (cloud >= 50) return u < 5 ? 'E' : 'D';
  if (u < 3) return 'F';
  if (u < 5) return 'E';
  return 'D';
}

/**
 * Briggs (1973) open-country coefficients. sigma-y = a x / sqrt(1 + 1e-4 x)
 * for every class; sigma-z = b x (1 + c x)^p.
 */
const BRIGGS_Y: Record<StabilityClass, number> = {
  A: 0.22,
  B: 0.16,
  C: 0.11,
  D: 0.08,
  E: 0.06,
  F: 0.04,
};

const BRIGGS_Z: Record<StabilityClass, { b: number; c: number; p: number }> = {
  A: { b: 0.2, c: 0, p: 0 },
  B: { b: 0.12, c: 0, p: 0 },
  C: { b: 0.08, c: 0.0002, p: -0.5 },
  D: { b: 0.06, c: 0.0015, p: -0.5 },
  E: { b: 0.03, c: 0.0003, p: -1 },
  F: { b: 0.016, c: 0.0003, p: -1 },
};

/** Initial (source-size) spread, m, added in quadrature like the existing D-class curves. */
const SIGMA_Y0_M = 30;
const SIGMA_Z0_M = 20;

/**
 * Horizontal turbulent spread sigma-y, m, at travel distance `xM` for a
 * stability class. Briggs open-country `a x / sqrt(1 + 1e-4 x)` added in
 * quadrature to a 30 m initial width, so class D equals the model's existing
 * `sqrt(30^2 + (0.08 x / sqrt(1 + 1e-4 x))^2)`. Monotonic in x; A widest,
 * F narrowest. Negative or non-finite x is treated as 0.
 */
export function sigmaYForClass(xM: number, cls: StabilityClass): number {
  const x = Math.max(0, finiteOr(xM, 0));
  const a = BRIGGS_Y[cls] ?? BRIGGS_Y.D;
  const s = (a * x) / Math.sqrt(1 + 0.0001 * x);
  return Math.sqrt(SIGMA_Y0_M * SIGMA_Y0_M + s * s);
}

/**
 * Vertical turbulent spread sigma-z, m, at travel distance `xM` for a
 * stability class. Briggs open-country curves added in quadrature to a 20 m
 * initial depth (class D equals the existing
 * `sqrt(20^2 + (0.06 x / sqrt(1 + 0.0015 x))^2)`), then capped at
 * `0.45 * mixingHeightM` when the mixing depth is known (finite, > 0).
 * Monotonic non-decreasing in x; A deepest, F shallowest.
 */
export function sigmaZForClass(xM: number, cls: StabilityClass, mixingHeightM: number): number {
  const x = Math.max(0, finiteOr(xM, 0));
  const k = BRIGGS_Z[cls] ?? BRIGGS_Z.D;
  const s = k.b * x * (k.c > 0 ? Math.pow(1 + k.c * x, k.p) : 1);
  const raw = Math.sqrt(SIGMA_Z0_M * SIGMA_Z0_M + s * s);
  const lid = knownLid(mixingHeightM);
  return lid === null ? raw : Math.min(raw, 0.45 * lid);
}

/** Clamp on synoptic and total vertical air speed, m/s. */
export const MAX_VERTICAL_MS = 0.5;
/** Height at which the synoptic vertical velocity reaches its full value, m. */
export const VERTICAL_TAPER_TOP_M = 1500;
/** e-folding depth of terrain-forced vertical motion, m. */
export const TERRAIN_DECAY_M = 300;

/**
 * Vertical air velocity (m/s, positive up) at height `zM` above ground.
 *
 * The synoptic 850 hPa vertical velocity `w850Ms` is clamped to +/- 0.5 m/s
 * and tapered linearly from 0 at the ground to its full value at 1500 m and
 * above, because the ground is a no-flow boundary. An optional terrain-forced
 * velocity (wind over a slope) acts fully at the ground and decays with
 * height `exp(-z / 300 m)`. The total is clamped to +/- 0.5 m/s so grid noise
 * cannot launch particles out of the atmosphere. Missing / non-finite inputs
 * count as 0.
 */
export function verticalAdvectionMs(zM: number, w850Ms: number | null, terrainSlopeMs?: number): number {
  const z = Math.max(0, finiteOr(zM, 0));
  const w = clamp(finiteOr(w850Ms, 0), -MAX_VERTICAL_MS, MAX_VERTICAL_MS);
  const taper = Math.min(1, z / VERTICAL_TAPER_TOP_M);
  const terrain = finiteOr(terrainSlopeMs, 0) * Math.exp(-z / TERRAIN_DECAY_M);
  const total = clamp(w * taper + terrain, -MAX_VERTICAL_MS, MAX_VERTICAL_MS);
  return total === 0 ? 0 : total; // normalise -0
}

/**
 * US EPA National Ambient Air Quality Standard for lead, ug/m3 (3-month
 * rolling average). A reference benchmark: an hourly model snapshot is not
 * a 3-month average, so a ratio above 1 is a screening flag, not a violation.
 */
export const EPA_LEAD_NAAQS_UG_M3 = 0.15;

/** Default breathing-zone slab depth, m. */
export const BREATHING_SLAB_M = 50;

/** Minimal particle snapshot needed by {@link breathingZoneStats}. */
export interface AirborneSnapshot {
  airLat: ArrayLike<number>;
  airLon: ArrayLike<number>;
  airZ: ArrayLike<number>;
  airMassKg: ArrayLike<number>;
  airCount: number;
}

/** Near-ground air concentration summary for one snapshot. */
export interface BreathingZoneStats {
  /** Highest cell-mean concentration in the slab, ug/m3 (0 when none). */
  peakUgM3: number;
  /** Centre of the peak cell, or null when no mass is in the slab. */
  peakAt: LatLon | null;
  /** Total airborne mass inside the slab, kg. */
  breathingMassKg: number;
  /** Slab depth used, m. */
  slabHeightM: number;
  /** Number of ground cells holding slab mass. */
  cellCount: number;
  /** `peakUgM3 / EPA_LEAD_NAAQS_UG_M3`. */
  naaqsRatio: number;
}

/**
 * Breathing-zone air concentration from a particle snapshot.
 *
 * Particles at `z <= slabHeightM` are binned into `cellDeg x cellDeg`
 * latitude/longitude cells (same indexing as the cloud and deposition layers).
 * Each cell's air volume is its area (from {@link metresPerDegree} at the
 * cell centre) times the slab depth, and the concentration is
 * `massKg * 1e9 / volumeM3` ug/m3. Particles above the slab, with
 * non-positive mass or non-finite coordinates are ignored.
 */
export function breathingZoneStats(
  snapshot: AirborneSnapshot,
  cellDeg = 0.1,
  slabHeightM = BREATHING_SLAB_M,
): BreathingZoneStats {
  const slab = Math.max(1e-6, finiteOr(slabHeightM, BREATHING_SLAB_M));
  const deg = finiteOr(cellDeg, 0.1) > 0 ? cellDeg : 0.1;
  const n = Math.max(
    0,
    Math.min(
      Math.floor(finiteOr(snapshot.airCount, 0)),
      snapshot.airLat.length,
      snapshot.airLon.length,
      snapshot.airZ.length,
      snapshot.airMassKg.length,
    ),
  );
  const cells = new Map<string, { i: number; j: number; massKg: number }>();
  let breathingMassKg = 0;
  for (let k = 0; k < n; k++) {
    const z = snapshot.airZ[k];
    const kg = snapshot.airMassKg[k];
    const la = snapshot.airLat[k];
    const lo = snapshot.airLon[k];
    if (!(kg > 0) || !(z <= slab) || !Number.isFinite(la) || !Number.isFinite(lo)) continue;
    const i = Math.floor((la + 90) / deg);
    const j = Math.floor((lo + 180) / deg);
    const key = `${i}:${j}`;
    const cur = cells.get(key);
    if (cur) cur.massKg += kg;
    else cells.set(key, { i, j, massKg: kg });
    breathingMassKg += kg;
  }

  let peakUgM3 = 0;
  let peakAt: LatLon | null = null;
  for (const c of cells.values()) {
    const lat = (c.i + 0.5) * deg - 90;
    const lon = (c.j + 0.5) * deg - 180;
    const { mLat, mLon } = metresPerDegree(lat);
    const areaM2 = Math.max(1, deg * mLat * deg * mLon);
    const ug = (c.massKg * 1e9) / (areaM2 * slab);
    if (ug > peakUgM3) {
      peakUgM3 = ug;
      peakAt = { lat, lon };
    }
  }

  return {
    peakUgM3,
    peakAt,
    breathingMassKg,
    slabHeightM: slab,
    cellCount: cells.size,
    naaqsRatio: peakUgM3 / EPA_LEAD_NAAQS_UG_M3,
  };
}
