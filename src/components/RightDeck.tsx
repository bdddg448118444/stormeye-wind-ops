import type { CSSProperties } from 'react';
import { ChevronRight, Copy, Crosshair, Link2, LocateFixed, Magnet, Navigation, ScanEye, Unlock, Video } from 'lucide-react';
import { TRACK_MODE_KEYS, TRACK_MODES, type TrackMode, type TrackPoint } from '../lib/trajectory';
import type { EyeTelemetry, TrackSample } from '../lib/eyeStats';
import type { SpeedUnit } from '../lib/wind';
import { MS_TO_MPH } from '../lib/wind';
import { fmtLat, fmtLon, fmtMotion, fmtNum, fmtSpeed, fmtTime, fmtZeta } from '../lib/format';
import type { StormMotion } from '../lib/nws';
import TrackChart from './TrackChart';
import { Stat } from './ui';

export interface LockedEyeView {
  id: string | null;
  label: string;
  source: 'nws' | 'vortex' | 'manual' | 'search' | 'url';
  color: string;
  lockTime: number;
  nws: StormMotion | null;
}

interface Props {
  open: boolean;
  onOpen: (v: boolean) => void;
  eye: LockedEyeView | null;
  pos: TrackPoint | null;
  telemetry: EyeTelemetry | null;
  series: TrackSample[];
  waypoints: TrackPoint[];
  mode: TrackMode;
  onMode: (m: TrackMode) => void;
  follow: boolean;
  onFollow: (v: boolean) => void;
  identify: boolean;
  onIdentify: (v: boolean) => void;
  onSnap: () => void;
  onUnlock: () => void;
  onCopyLink: () => void;
  onFlyWaypoint: (p: TrackPoint) => void;
  unit: SpeedUnit;
  modeColor: string;
  microState: string;
  gfsReady: boolean;
  t: number;
}

const SOURCE_LABEL: Record<LockedEyeView['source'], string> = {
  nws: 'NWS RADAR CELL',
  vortex: 'GFS VORTEX',
  manual: 'PINNED',
  search: 'SEARCH',
  url: 'SHARED LINK',
};

export default function RightDeck(p: Props) {
  if (!p.open) {
    return (
      <button type="button" className="deck-tab right-3" onClick={() => p.onOpen(true)} aria-label="Open eye telemetry deck">
        <Crosshair size={16} />
        {p.eye && <span className="h-1.5 w-1.5 rounded-full bg-amber" />}
      </button>
    );
  }
  return (
    <aside className="deck deck-right hud-panel" aria-label="Locked eye telemetry">
      <div className="flex items-center gap-2 border-b border-line px-3 py-2">
        <ScanEye size={15} className="text-cyan" />
        <span className="text-[10.5px] font-semibold tracking-[0.18em] text-ink-1">EYE TRACKER</span>
        <button
          type="button"
          className={`btn-identify ml-auto ${p.identify ? 'on' : ''}`}
          onClick={() => p.onIdentify(!p.identify)}
          title="Click the map to drop an eye lock (shortcut: I, or Shift+Click anytime)"
        >
          <LocateFixed size={13} /> {p.identify ? 'CLICK MAP…' : 'IDENTIFY STORM EYE'}
        </button>
        <button type="button" className="icon-btn" onClick={() => p.onOpen(false)} aria-label="Collapse deck">
          <ChevronRight size={15} />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">{p.eye && p.pos ? <Locked {...p} eye={p.eye} pos={p.pos} /> : <Empty {...p} />}</div>
    </aside>
  );
}

function Empty(p: Props) {
  return (
    <div className="space-y-3 p-4 text-[12.5px] leading-relaxed text-ink-2">
      <div className="empty-reticle" aria-hidden="true" />
      <p className="text-center text-ink-1">No storm eye locked.</p>
      <ul className="space-y-1.5 text-[12px]">
        <li>
          • Press <b className="text-cyan">IDENTIFY STORM EYE</b> (or <span className="kbd">I</span>) then click a swirl on radar/wind.
        </li>
        <li>
          • <span className="kbd">Shift</span>+Click anywhere for an instant lock.
        </li>
        <li>• Pick a radar-tracked NWS cell or GFS vortex from the left deck.</li>
        <li>• Search a city / coordinate and hit LOCK.</li>
      </ul>
      {!p.gfsReady && <p className="text-[11px] text-amber">Waiting for the GFS wind grid…</p>}
    </div>
  );
}

function Locked(p: Props & { eye: LockedEyeView; pos: TrackPoint }) {
  const { eye, pos, telemetry: tm, unit } = p;
  const modeStyle = { '--c': p.modeColor } as CSSProperties;
  return (
    <div className="space-y-3 p-3">
      <div className="eye-card" style={{ '--c': eye.color } as CSSProperties}>
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <div className="num text-[9.5px] tracking-[0.2em]" style={{ color: eye.color }}>
              ● LOCKED · {SOURCE_LABEL[eye.source]}
            </div>
            <div className="mt-0.5 line-clamp-2 text-[14px] leading-snug font-semibold text-ink-0">{eye.label}</div>
          </div>
          <button type="button" className="icon-btn" onClick={p.onUnlock} title="Release eye lock" aria-label="Release eye lock">
            <Unlock size={14} />
          </button>
        </div>
        <div className="num mt-2 grid grid-cols-2 gap-x-3 text-[13px] text-ink-0">
          <span>{fmtLat(pos.lat)}</span>
          <span>{fmtLon(pos.lon)}</span>
        </div>
        <div className="mt-1.5 flex items-center gap-1.5 text-[12.5px] text-emerald">
          <Navigation size={13} style={{ transform: `rotate(${pos.headingDeg}deg)` }} />
          <span className="num">{fmtMotion(pos.headingDeg, pos.speedMs, unit)}</span>
        </div>
        {eye.nws && (
          <div className="num mt-1 text-[10.5px] text-ink-2">
            NWS radar motion: from {eye.nws.fromDeg}° @ {eye.nws.speedKt} kt
            {eye.nws.timeMs ? ` · fix ${fmtTime(eye.nws.timeMs)}` : ''}
          </div>
        )}
        {pos.extrapolated && <div className="mt-1 text-[10.5px] text-amber">Beyond grid — extrapolating on persistence.</div>}
      </div>

      <div className="grid grid-cols-3 gap-1.5">
        <Stat label="Pressure" value={fmtNum(tm?.pressure ?? NaN, 1)} unit="hPa" />
        <Stat label="Max wind" value={fmtSpeed(tm?.maxWind ?? NaN, unit, false)} unit={unitShort(unit)} accent="var(--color-cyan)" />
        <Stat label="Max gust" value={fmtSpeed(tm?.maxGust ?? NaN, unit, false)} unit={unitShort(unit)} accent="var(--color-amber)" />
        <Stat label="850 inflow" value={fmtSpeed(tm?.inflow850 ?? NaN, unit, false)} unit={unitShort(unit)} />
        <Stat label="Spin ζ850" value={fmtZeta(tm?.zeta ?? NaN)} unit="e-5/s" accent={(tm?.zeta ?? 0) > 0 ? 'var(--color-crimson)' : undefined} />
        <Stat label="CAPE" value={fmtNum(tm?.cape ?? NaN, 0)} unit="J/kg" />
      </div>

      <div>
        <div className="deck-label">Tracking physics</div>
        <div className="space-y-1">
          {TRACK_MODE_KEYS.map((m) => (
            <button
              key={m}
              type="button"
              className={`mode-btn ${p.mode === m ? 'on' : ''}`}
              style={p.mode === m ? modeStyle : undefined}
              onClick={() => p.onMode(m)}
              aria-pressed={p.mode === m}
            >
              <div className="text-[12px] font-semibold">{TRACK_MODES[m].label}</div>
              <div className="text-[10.5px] text-ink-3">{TRACK_MODES[m].desc}</div>
            </button>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-2 gap-1.5">
        <button type="button" className={`action-btn ${p.follow ? 'on' : ''}`} onClick={() => p.onFollow(!p.follow)} aria-pressed={p.follow}>
          <Video size={14} /> {p.follow ? 'FOLLOWING EYE' : 'FOLLOW EYE'}
        </button>
        <button type="button" className="action-btn" onClick={p.onSnap} title="Snap into the strongest vorticity / lowest pressure within 2.5° (or nearest severe cell)">
          <Magnet size={14} /> SNAP TO EYE
        </button>
        <button type="button" className="action-btn col-span-2" onClick={p.onCopyLink}>
          <Link2 size={14} /> COPY LIVE TRACKER LINK <Copy size={12} className="opacity-60" />
        </button>
      </div>

      <div>
        <div className="deck-label justify-between">
          <span>24h along-track forecast</span>
          <span className="num text-[9.5px] text-ink-3">{p.microState === 'ok' ? 'HI-RES EYE GRID' : p.microState === 'loading' ? 'LOADING EYE GRID…' : 'NATIONAL GRID'}</span>
        </div>
        <TrackChart
          series={p.series}
          unit={unit}
          color={p.modeColor}
          cursorLeadH={(() => {
            const h = (p.t - eye.lockTime) / 3_600_000;
            return h >= 0 && h <= 24 ? h : null;
          })()}
        />
      </div>

      <div>
        <div className="deck-label">Waypoints</div>
        <table className="num w-full text-[11px]">
          <thead>
            <tr className="text-left text-[9.5px] tracking-wider text-ink-3">
              <th className="py-1 font-normal">T+</th>
              <th className="font-normal">POSITION</th>
              <th className="font-normal">ETA</th>
              <th className="text-right font-normal">MOVE</th>
            </tr>
          </thead>
          <tbody>
            {p.waypoints.map((w) => (
              <tr key={w.leadH} className="cursor-pointer border-t border-line/60 hover:bg-white/5" onClick={() => p.onFlyWaypoint(w)}>
                <td className="py-1 font-semibold" style={{ color: p.modeColor }}>
                  +{w.leadH}h
                </td>
                <td className="text-ink-1">
                  {w.lat.toFixed(2)}, {w.lon.toFixed(2)}
                </td>
                <td className="text-ink-2">{fmtTime(w.t, w.leadH >= 12)}</td>
                <td className="text-right text-ink-1">{fmtSpeed(w.speedMs * MS_TO_MPH, unit)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function unitShort(u: SpeedUnit) {
  return u === 'kts' ? 'kt' : u === 'ms' ? 'm/s' : 'mph';
}
