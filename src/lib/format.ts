import { compass16, fmtBearing, fromMph, MS_TO_MPH, unitLabel, type SpeedUnit } from './wind';

export function fmtLat(lat: number): string {
  return `${Math.abs(lat).toFixed(2)}°${lat >= 0 ? 'N' : 'S'}`;
}
export function fmtLon(lon: number): string {
  return `${Math.abs(lon).toFixed(2)}°${lon >= 0 ? 'E' : 'W'}`;
}
export function fmtLatLon(lat: number, lon: number): string {
  return `${fmtLat(lat)} ${fmtLon(lon)}`;
}

export function fmtSpeed(mph: number, unit: SpeedUnit, withUnit = true): string {
  if (!Number.isFinite(mph)) return '—';
  const v = fromMph(mph, unit);
  const s = v >= 100 || unit !== 'ms' ? Math.round(v).toString() : v.toFixed(1);
  return withUnit ? `${s} ${unitLabel(unit)}` : s;
}

export function fmtNum(x: number, digits = 0, suffix = ''): string {
  return Number.isFinite(x) ? `${x.toFixed(digits)}${suffix}` : '—';
}

/** "Moving ENE 064° @ 31 mph" */
export function fmtMotion(headingDeg: number, speedMs: number, unit: SpeedUnit): string {
  const mph = speedMs * MS_TO_MPH;
  if (mph < 1) return 'Nearly stationary';
  return `Moving ${compass16(headingDeg)} ${fmtBearing(headingDeg)}° @ ${fmtSpeed(mph, unit)}`;
}

export function fmtTime(ms: number, withDay = false): string {
  return new Date(ms).toLocaleTimeString([], {
    hour: 'numeric',
    minute: '2-digit',
    ...(withDay ? { weekday: 'short' } : {}),
  });
}

/** Time in a specific timezone, with a short zone label. */
export function fmtTimeInZone(ms: number, timeZone: string, withDay = false): string {
  return new Date(ms).toLocaleTimeString([], {
    hour: 'numeric',
    minute: '2-digit',
    timeZone,
    timeZoneName: 'short',
    ...(withDay ? { weekday: 'short' } : {}),
  });
}

export function fmtZulu(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getUTCHours()).padStart(2, '0')}${String(d.getUTCMinutes()).padStart(2, '0')}Z`;
}

export function fmtAgo(ms: number | null, now: number): string {
  if (!ms) return 'never';
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60 ? `${s % 60}s ` : ''}ago`;
  return `${Math.floor(m / 60)}h ${m % 60}m ago`;
}

/** Timeline offset label: "LIVE NOW", "+6h 20m", "-1h 10m". */
export function fmtOffset(min: number): string {
  if (Math.abs(min) < 0.5) return 'LIVE NOW';
  const sign = min > 0 ? '+' : '−';
  const a = Math.round(Math.abs(min));
  const h = Math.floor(a / 60);
  const m = a % 60;
  return `${sign}${h ? `${h}h` : ''}${h && m ? ' ' : ''}${m || !h ? `${m}m` : ''}`;
}

/** Vorticity in units of 1e-5 s^-1 with sign. */
export function fmtZeta(z: number): string {
  if (!Number.isFinite(z)) return '—';
  const v = z / 1e-5;
  return `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(1)}`;
}

export function esc(s: unknown): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}
