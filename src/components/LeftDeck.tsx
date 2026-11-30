import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { ChevronLeft, Cloud, Crosshair, Layers, Radar, ScanEye, Tornado, Wind } from 'lucide-react';
import type { ParticleOptions } from '../engine/ParticleEngine';
import type { RadarMode } from '../lib/urlState';
import type { SpeedUnit } from '../lib/wind';
import { fmtLatLon } from '../lib/format';
import PlumePanel, { type PlumeUiState } from './PlumePanel';
import { Segmented, Slider, Toggle } from './ui';

export interface DetectedItem {
  id: string;
  kind: 'cell' | 'vortex';
  isAirHazard?: boolean;
  title: string;
  sub: string;
  badge: string;
  color: string;
  lat: number;
  lon: number;
  motion?: string;
}

interface Props {
  open: boolean;
  onOpen: (v: boolean) => void;
  items: DetectedItem[];
  lockedId: string | null;
  onLock: (id: string) => void;
  onPlumeTarget?: (id: string) => void;
  onFly: (lat: number, lon: number) => void;
  gfsReady: boolean;
  nwsReady: boolean;
  particles: ParticleOptions;
  onParticles: (p: Partial<ParticleOptions>) => void;
  radar: RadarMode;
  onRadar: (r: RadarMode) => void;
  radarOpacity: number;
  onRadarOpacity: (v: number) => void;
  showAlerts: boolean;
  onShowAlerts: (v: boolean) => void;
  showSpc: boolean;
  onShowSpc: (v: boolean) => void;
  showTargets: boolean;
  onShowTargets: (v: boolean) => void;
  showStates: boolean;
  onShowStates: (v: boolean) => void;
  showAq: boolean;
  onShowAq: (v: boolean) => void;
  unit: SpeedUnit;
  onUnit: (u: SpeedUnit) => void;
  plume: PlumeUiState;
}

export default function LeftDeck(p: Props) {
  const [tab, setTab] = useState<'eyes' | 'layers'>('eyes');

  // Enabling the plume should reveal its controls, not leave them behind the
  // Storm Eyes tab. Closing the deck afterwards is still the user's choice.
  useEffect(() => {
    if (!p.plume.enabled) return;
    setTab('layers');
    p.onOpen(true);
  }, [p.plume.enabled, p.onOpen]);
  if (!p.open) {
    return (
      <button type="button" className="deck-tab left-3" onClick={() => p.onOpen(true)} aria-label="Open storm eyes & layers deck">
        <ScanEye size={16} />
        <span className="num text-[11px]">{p.items.length}</span>
      </button>
    );
  }
  const cells = p.items.filter((i) => i.kind === 'cell');
  const vortices = p.items.filter((i) => i.kind === 'vortex');
  return (
    <aside className="deck deck-left hud-panel" aria-label="Storm eyes and layers">
      <div className="flex items-center gap-1 border-b border-line p-1.5">
        <button type="button" className={`deck-tabbtn ${tab === 'eyes' ? 'on' : ''}`} onClick={() => setTab('eyes')}>
          <ScanEye size={14} /> STORM EYES
          <span className="num ml-1 rounded bg-white/5 px-1 text-[10px]">{p.items.length}</span>
        </button>
        <button type="button" className={`deck-tabbtn ${tab === 'layers' ? 'on' : ''}`} onClick={() => setTab('layers')}>
          <Layers size={14} /> LAYERS
        </button>
        <button type="button" className="icon-btn ml-auto" onClick={() => p.onOpen(false)} aria-label="Collapse deck">
          <ChevronLeft size={15} />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {tab === 'eyes' ? (
          <div className="p-2">
            <Group
              {...p}
              title="NWS Warnings, Air & Radar Cells"
              icon={<Tornado size={13} />}
              empty={p.nwsReady ? 'No active severe, tropical, marine, or air/hazmat warnings right now.' : 'Loading NWS alerts…'}
              items={cells}
            />
            <Group
              {...p}
              title="Synoptic Vortex Centers (GFS ζ + MSLP)"
              icon={<Wind size={13} />}
              empty={p.gfsReady ? 'No organized cyclonic lows on the CONUS grid at this hour.' : 'Scanning GFS grid…'}
              items={vortices}
            />
            <p className="px-2 pt-2 pb-1 text-[11px] leading-relaxed text-ink-3">
              Tip: <span className="kbd">Shift</span>+Click any swirl on the map, or use <b className="text-ink-2">IDENTIFY</b>, to drop an eye lock.
            </p>
          </div>
        ) : (
          <div className="space-y-4 p-3">
            <PlumePanel {...p.plume} />
            <div>
              <div className="deck-label">
                <Radar size={13} /> Doppler radar
              </div>
              <Segmented
                size="sm"
                value={p.radar}
                onChange={p.onRadar}
                ariaLabel="Radar mode"
                options={[
                  { value: 'auto', label: 'AUTO', title: 'Loop frames when scrubbing the past, live HD NEXRAD at now / forecast' },
                  { value: 'hd', label: 'HD LIVE', title: 'Iowa Mesonet NEXRAD composite (live)' },
                  { value: 'loop', label: 'LOOP', title: 'RainViewer 2-hour radar history' },
                  { value: 'off', label: 'OFF' },
                ]}
              />
              <Slider label="Radar opacity" min={0.2} max={1} step={0.05} value={p.radarOpacity} onChange={p.onRadarOpacity} display={`${Math.round(p.radarOpacity * 100)}%`} />
            </div>
            <div>
              <div className="deck-label">
                <Wind size={13} /> Wind streamlines
              </div>
              <Toggle label="Particle streamlines" checked={p.particles.enabled} onChange={(v) => p.onParticles({ enabled: v })} />
              <Toggle label="Wind-speed colour wash" checked={p.particles.wash} onChange={(v) => p.onParticles({ wash: v })} />
              <Slider label="Density" min={1000} max={9000} step={250} value={p.particles.count} onChange={(v) => p.onParticles({ count: v })} display={p.particles.count.toLocaleString()} />
              <Slider label="Speed" min={0.25} max={3} step={0.05} value={p.particles.speed} onChange={(v) => p.onParticles({ speed: v })} display={`${p.particles.speed.toFixed(2)}×`} />
              <Slider label="Trail persistence" min={0} max={1} step={0.02} value={p.particles.trail} onChange={(v) => p.onParticles({ trail: v })} display={`${Math.round(p.particles.trail * 100)}%`} />
            </div>
            <div>
              <div className="deck-label">
                <Layers size={13} /> Overlays
              </div>
              <Toggle label="US state boundaries (B)" checked={p.showStates} onChange={p.onShowStates} />
              <Toggle label="AQ meters: PM2.5 AirNow + Clarity (A)" checked={p.showAq} onChange={p.onShowAq} />
              <Toggle label="NWS active alerts" checked={p.showAlerts} onChange={p.onShowAlerts} />
              <Toggle label="SPC Day 1 convective outlook" checked={p.showSpc} onChange={p.onShowSpc} />
              <Toggle label="Detected eyes & cells markers" checked={p.showTargets} onChange={p.onShowTargets} />
            </div>
            <div>
              <div className="deck-label">Units</div>
              <Segmented
                size="sm"
                value={p.unit}
                onChange={p.onUnit}
                ariaLabel="Speed units"
                options={[
                  { value: 'mph', label: 'MPH' },
                  { value: 'kts', label: 'KTS' },
                  { value: 'ms', label: 'M/S' },
                ]}
              />
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}

function Group({
  title,
  icon,
  empty,
  items,
  lockedId,
  onLock,
  onPlumeTarget,
  onFly,
}: Props & { title: string; icon: ReactNode; empty: string; items: DetectedItem[] }) {
  return (
    <div className="mb-2">
      <div className="deck-label px-1">
        {icon} {title}
      </div>
      {items.length === 0 ? (
        <div className="rounded-md border border-dashed border-line px-3 py-3 text-[11.5px] text-ink-3">{empty}</div>
      ) : (
        <ul className="space-y-1">
          {items.map((it) => (
            <li key={it.id}>
              <div className={`eye-item ${lockedId === it.id ? 'locked' : ''}`} style={{ '--c': it.color } as CSSProperties}>
                <button type="button" className="min-w-0 flex-1 text-left" onClick={() => onFly(it.lat, it.lon)} title="Fly to">
                  <div className="flex items-center gap-1.5">
                    <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: it.color, boxShadow: `0 0 8px ${it.color}` }} />
                    <span className="truncate text-[12.5px] font-medium text-ink-0">{it.title}</span>
                  </div>
                  <div className="truncate pl-3.5 text-[11px] text-ink-2">{it.sub}</div>
                  <div className="num truncate pl-3.5 text-[10.5px] text-ink-3">
                    {it.badge} · {fmtLatLon(it.lat, it.lon)}
                  </div>
                  {it.motion && <div className="num truncate pl-3.5 text-[10.5px] text-emerald">{it.motion}</div>}
                </button>
                <div className="flex shrink-0 flex-col gap-1">
                  <button type="button" className="btn-chip" onClick={() => onLock(it.id)} title="Lock eye & compute 24h track">
                    <Crosshair size={12} /> {lockedId === it.id ? 'LOCKED' : 'LOCK'}
                  </button>
                  {it.isAirHazard && onPlumeTarget && (
                    <button
                      type="button"
                      className="btn-chip"
                      onClick={() => onPlumeTarget(it.id)}
                      title="Track 7-day wind plume drift from this alert area"
                    >
                      <Cloud size={11} /> PLUME
                    </button>
                  )}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
