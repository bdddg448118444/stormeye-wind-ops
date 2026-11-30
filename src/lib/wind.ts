// Wind vector conventions and unit helpers.
//
// Meteorological direction = the compass bearing the wind blows FROM.
// A "from 270°" (westerly) wind pushes air toward the east, so u > 0.
//   u (eastward)  = -speed * sin(dir)
//   v (northward) = -speed * cos(dir)

export const DEG2RAD = Math.PI / 180;
export const RAD2DEG = 180 / Math.PI;
export const MPH_TO_MS = 0.44704;
export const KT_TO_MS = 0.514444;
export const MS_TO_MPH = 1 / MPH_TO_MS;
export const KT_TO_MPH = KT_TO_MS / MPH_TO_MS;

export type SpeedUnit = 'mph' | 'kts' | 'ms';

export interface UV {
  u: number;
  v: number;
}

/** Normalise any angle to [0, 360). */
export function normDeg(deg: number): number {
  const d = deg % 360;
  return d < 0 ? d + 360 : d;
}

/** Meteorological (speed, from-direction) to eastward/northward vector (same speed unit). */
export function windToUV(speed: number, fromDeg: number): UV {
  const r = fromDeg * DEG2RAD;
  return { u: -speed * Math.sin(r), v: -speed * Math.cos(r) };
}

export interface WindPolar {
  speed: number;
  /** Meteorological direction the wind comes FROM, [0, 360). */
  fromDeg: number;
  /** Heading the air is moving TOWARD, [0, 360). */
  towardDeg: number;
}

/** Eastward/northward vector back to speed + from/toward bearings. */
export function uvToWind(u: number, v: number): WindPolar {
  const speed = Math.hypot(u, v);
  if (speed < 1e-9) return { speed: 0, fromDeg: 0, towardDeg: 0 };
  const towardDeg = normDeg(Math.atan2(u, v) * RAD2DEG);
  return { speed, towardDeg, fromDeg: normDeg(towardDeg + 180) };
}

/** Convert a speed in mph into the chosen display unit. */
export function fromMph(mph: number, unit: SpeedUnit): number {
  switch (unit) {
    case 'kts':
      return mph / KT_TO_MPH;
    case 'ms':
      return mph * MPH_TO_MS;
    default:
      return mph;
  }
}

export function unitLabel(unit: SpeedUnit): string {
  return unit === 'kts' ? 'kt' : unit === 'ms' ? 'm/s' : 'mph';
}

const COMPASS16 = [
  'N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE',
  'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW',
] as const;

/** 16-point compass name for a bearing. */
export function compass16(deg: number): string {
  return COMPASS16[Math.round(normDeg(deg) / 22.5) % 16];
}

/** Zero-padded 3-digit bearing, e.g. 64 -> "064". */
export function fmtBearing(deg: number): string {
  return String(Math.round(normDeg(deg)) % 360).padStart(3, '0');
}
