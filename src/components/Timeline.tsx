import { Crosshair, Pause, Play, Radio } from 'lucide-react';
import { PLAY_SPEEDS, TIMELINE_MAX, TIMELINE_MIN, type PlaySpeed } from '../hooks/useTimeline';
import { fmtOffset, fmtTime, fmtZulu } from '../lib/format';
import { speedGradientCss } from '../lib/colors';
import { fromMph, unitLabel, type SpeedUnit } from '../lib/wind';
import { Segmented } from './ui';
import { useCssVarHeight } from '../hooks/useCssVarHeight';
import type { ReactNode } from 'react';

interface Props {
  offsetMin: number;
  onScrub: (m: number) => void;
  playing: boolean;
  onPlay: (v: boolean) => void;
  speed: PlaySpeed;
  onSpeed: (s: PlaySpeed) => void;
  onLive: () => void;
  isLive: boolean;
  t: number;
  radarLabel: string;
  radarTicks: number[];
  unit: SpeedUnit;
  levelLabel: string;
  readout: ReactNode;
}

const SPAN = TIMELINE_MAX - TIMELINE_MIN;
const pct = (m: number) => ((m - TIMELINE_MIN) / SPAN) * 100;

export default function Timeline(p: Props) {
  const legendStops = [0, 25, 50, 100, 150, 200];
  const barRef = useCssVarHeight<HTMLDivElement>('--bottom-offset', 20);
  return (
    <div ref={barRef} className="pointer-events-none absolute inset-x-0 bottom-0 z-20 flex justify-center px-3 pb-3">
      <div className="hud-panel pointer-events-auto w-full max-w-[1120px] px-3 pt-2 pb-2.5">
        <div className="mb-2 flex min-h-[22px] items-center gap-2 overflow-hidden border-b border-line pb-2 text-[11px]">
          <Crosshair size={13} className="shrink-0 text-cyan" />
          <div className="num min-w-0 flex-1 truncate text-ink-1">{p.readout}</div>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-3">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              className="play-btn"
              onClick={() => p.onPlay(!p.playing)}
              aria-label={p.playing ? 'Pause timeline' : 'Play timeline'}
              title="Play / pause (Space)"
            >
              {p.playing ? <Pause size={16} /> : <Play size={16} className="translate-x-[1px]" />}
            </button>
            <Segmented
              size="sm"
              value={p.speed}
              onChange={p.onSpeed}
              ariaLabel="Playback speed"
              options={PLAY_SPEEDS.map((s) => ({ value: s, label: `${s}×` }))}
            />
            <button type="button" className={`live-btn ${p.isLive ? 'on' : ''}`} onClick={p.onLive} title="Jump to live now">
              <Radio size={13} /> LIVE NOW
            </button>
          </div>
          <div className="min-w-[110px] leading-tight">
            <div className={`num text-[15px] font-semibold ${p.isLive ? 'text-emerald' : p.offsetMin < 0 ? 'text-amber' : 'text-cyan'}`}>
              {fmtOffset(p.offsetMin)}
            </div>
            <div className="num text-[10.5px] text-ink-2">
              {fmtTime(p.t, true)} · {fmtZulu(p.t)}
            </div>
          </div>

          <div className="relative min-w-[220px] flex-1 pt-1 pb-5">
            <div className="timeline-track">
              <div className="absolute inset-y-0 left-0 rounded-l bg-amber/15" style={{ width: `${pct(0)}%` }} />
              {p.radarTicks.map((m) => (
                <span key={m} className="absolute top-0 h-full w-px bg-amber/50" style={{ left: `${pct(m)}%` }} />
              ))}
              <span className="absolute -top-1 -bottom-1 w-[2px] bg-emerald shadow-[0_0_8px_var(--color-emerald)]" style={{ left: `${pct(0)}%` }} />
              <div className="absolute inset-y-0 left-0 rounded-l bg-cyan/20" style={{ width: `${pct(p.offsetMin)}%` }} />
            </div>
            <input
              type="range"
              className="tac-range timeline-input absolute inset-x-0 top-0"
              min={TIMELINE_MIN}
              max={TIMELINE_MAX}
              step={10}
              value={Math.round(p.offsetMin)}
              onChange={(e) => {
                p.onPlay(false);
                p.onScrub(Number(e.target.value));
              }}
              aria-label="Timeline: 2 hours past to 24 hours forecast"
              aria-valuetext={fmtOffset(p.offsetMin)}
            />
            <div className="num pointer-events-none absolute inset-x-0 bottom-0 h-3.5 text-[9.5px] leading-none text-ink-3">
              {[-120, 0, 360, 720, 1080, 1440].map((m) => (
                <span
                  key={m}
                  className={`absolute bottom-0 ${m === -120 ? 'translate-x-0' : m === 1440 ? '-translate-x-full' : '-translate-x-1/2'} ${m === 0 ? 'text-emerald' : ''}`}
                  style={{ left: `${pct(m)}%` }}
                >
                  {m === 0 ? 'NOW' : m < 0 ? '−2h' : `+${m / 60}h`}
                </span>
              ))}
            </div>
          </div>

          <div className="flex items-center gap-3">
            <div className="hidden text-[10px] leading-tight text-ink-2 md:block">
              <div className="tracking-[0.14em] uppercase">Radar</div>
              <div className="num text-ink-1">{p.radarLabel}</div>
            </div>
            <div className="w-[170px]">
              <div className="flex justify-between text-[9.5px] tracking-[0.12em] text-ink-2 uppercase">
                <span>{p.levelLabel}</span>
                <span>{unitLabel(p.unit)}</span>
              </div>
              <div className="mt-1 h-2 rounded-sm" style={{ background: speedGradientCss() }} />
              <div className="num relative mt-0.5 h-3 text-[9px] text-ink-3">
                {legendStops.map((s) => (
                  <span key={s} className="absolute -translate-x-1/2" style={{ left: `${(s / 200) * 100}%` }}>
                    {Math.round(fromMph(s, p.unit))}
                  </span>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
