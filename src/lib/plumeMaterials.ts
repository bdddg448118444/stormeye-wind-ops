// Material / particulate screening profiles for the IAAAP plume. Pure data +
// tiny helpers: no DOM, no fetch.
//
// Only lead (Pb) is confirmed for the Nov 25 blast: about 9,500 lb of
// degraded lead azide. Every other profile is a HYPOTHETICAL screen built on
// contaminants that IAAAP's own EPA Superfund / FUSRAP records list for the
// site's history. None of them is reported for this release. Each profile only
// changes the particle physics (density -> settling speed, dry / wet removal
// strength), the starting mass and the breathing-zone reference value.

/** Pb inventory: 9,500 lb lead azide x Pb share of Pb(N3)2 (207.2 / 291.24) = ~3,066 kg. */
const LEAD_KG = 9500 * 0.45359237 * (207.2 / 291.24);

export type PlumeMaterialId = 'pb' | 'du' | 'metals' | 'energetics' | 'gas';

export const PLUME_MATERIAL_IDS: readonly PlumeMaterialId[] = ['pb', 'du', 'metals', 'energetics', 'gas'];

/** Draw order in "Compare All" view: lightest / widest on bottom, heaviest / tightest (DU) on top. */
export const PLUME_COMPARE_ORDER: readonly PlumeMaterialId[] = ['gas', 'energetics', 'metals', 'pb', 'du'];

/** Distinct airborne-cloud / primary UI colour for each material profile. */
export const PLUME_MATERIAL_COLORS: Record<PlumeMaterialId, string> = {
  pb: '#f472b6',
  du: '#a3e635',
  metals: '#38bdf8',
  energetics: '#fb923c',
  gas: '#c084fc',
};

/** Contrasting ground-fallout / wet-washout colour for each material so airborne vs ground never blend together. */
export const PLUME_FALLOUT_COLORS: Record<PlumeMaterialId, string> = {
  pb: '#f97316',
  du: '#eab308',
  metals: '#6366f1',
  energetics: '#ef4444',
  gas: '#14b8a6',
};

export const DEFAULT_PLUME_MATERIAL: PlumeMaterialId = 'pb';

export interface PlumeMaterialSpec {
  id: PlumeMaterialId;
  /** Pill label (e.g. `Pb`, `RDX/Soot`). */
  short: string;
  /** Full name for titles and tooltips. */
  name: string;
  /** Particle density, kg/m3 (0 for a gas). */
  densityKgM3: number;
  /** False = no gravitational settling at all (gas / vapour). */
  settling: boolean;
  /** Multiplier on the surface dry-deposition velocity. */
  dryFactor: number;
  /** Multiplier on the below-cloud rain / snow scavenging rate. */
  wetFactor: number;
  /** Inventory the screen starts from, kg (before the airborne fraction). */
  defaultMassKg: number;
  /** Breathing-zone reference concentration, ug/m3. */
  benchmarkUgM3: number;
  benchmarkLabel: string;
  /** `confirmed` = reported for this release; `hypothetical` = legacy-site screen only. */
  status: 'confirmed' | 'hypothetical';
  note: string;
}

export const PLUME_MATERIALS: Record<PlumeMaterialId, PlumeMaterialSpec> = {
  pb: {
    id: 'pb',
    short: 'Pb',
    name: 'Lead (Pb)',
    densityKgM3: 11_340,
    settling: true,
    dryFactor: 1,
    wetFactor: 1,
    defaultMassKg: LEAD_KG,
    benchmarkUgM3: 0.15,
    benchmarkLabel: 'EPA Pb NAAQS (3-mo)',
    status: 'confirmed',
    note: 'Confirmed: about 9,500 lb of degraded lead azide (~3,066 kg of Pb) destroyed in the Nov 25 open detonation.',
  },
  du: {
    id: 'du',
    short: 'DU',
    name: 'Depleted uranium dust (DU)',
    densityKgM3: 19_100,
    settling: true,
    dryFactor: 1,
    wetFactor: 1.1,
    defaultMassKg: 100,
    benchmarkUgM3: 0.1,
    benchmarkLabel: 'NRC/ATSDR DU ref',
    status: 'hypothetical',
    note: 'Verified IAAAP FUSRAP legacy (1965–1973 Firing Site 12 hydroshots; DU soil cleanup completed). Hypothetical 100 kg dust-resuspension screen only — NOT confirmed in this blast.',
  },
  metals: {
    id: 'metals',
    short: 'Metals',
    name: 'Heavy metals (Ba / Sb / Be / Hg)',
    densityKgM3: 5500,
    settling: true,
    dryFactor: 1,
    wetFactor: 1,
    defaultMassKg: 500,
    benchmarkUgM3: 0.5,
    benchmarkLabel: 'Heavy-metal ref',
    status: 'hypothetical',
    note: 'Verified IAAAP EPA Superfund contaminants of concern (primers, detonators, mercury fulminate). Hypothetical 500 kg co-contaminant screen only.',
  },
  energetics: {
    id: 'energetics',
    short: 'RDX/Soot',
    name: 'RDX / HMX / TNT residue & soot',
    densityKgM3: 1650,
    settling: true,
    dryFactor: 0.8,
    wetFactor: 0.85,
    defaultMassKg: 1000,
    benchmarkUgM3: 35,
    benchmarkLabel: 'EPA 24h PM2.5 ref',
    status: 'hypothetical',
    note: 'Verified IAAAP EPA Superfund energetics + detonation soot. Hypothetical 1,000 kg fine-smoke screen only.',
  },
  gas: {
    id: 'gas',
    short: 'Gas',
    name: 'Detonation gas / NOx vapour',
    densityKgM3: 0,
    settling: false,
    dryFactor: 0.4,
    wetFactor: 2.2,
    defaultMassKg: 1000,
    benchmarkUgM3: 188,
    benchmarkLabel: 'EPA 1h NO2 ref',
    status: 'hypothetical',
    note: 'Soluble nitrogen oxides & detonation vapours — no gravity drop, cleared mainly by storm washout and dilution. Hypothetical 1,000 kg screen.',
  },
};

export function isPlumeMaterialId(x: unknown): x is PlumeMaterialId {
  return typeof x === 'string' && (PLUME_MATERIAL_IDS as readonly string[]).includes(x);
}

/** Spec for an id, falling back to lead for anything unknown or omitted. */
export function plumeMaterial(id: PlumeMaterialId | null | undefined): PlumeMaterialSpec {
  return PLUME_MATERIALS[isPlumeMaterialId(id) ? id : DEFAULT_PLUME_MATERIAL];
}
