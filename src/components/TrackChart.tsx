// Two stacked small-multiples (wind, pressure) sharing the lead-time axis.
// One measure per chart and one y-scale each — never a dual axis.
import { useMemo, useRef, useState, type PointerEvent } from 'react';
import type { TrackSample } from '../lib/eyeStats';
import { fromMph, unitLabel, type SpeedUnit } from '../lib/wind';
import { fmtTime } from '../lib/format';

interface Props {
  series: TrackSample[];
  unit: SpeedUnit;
  /** Current timeline lead (h) relative to the track start, for the "now" marker. */
  cursorLeadH: number | null;
  color: string;
}

const W = 300;
const H = 64;
const PAD_L = 42;
const PAD_R = 8;
const PAD_T = 8;
const PAD_B = 4;

function niceRange(vals: number[], minSpan: number): [number, number] {
  const f = vals.filter(Number.isFinite);
  if (!f.length) return [0, 1];
  let lo = Math.min(...f);
  let hi = Math.max(...f);
  if (hi - lo < minSpan) {
    const mid = (hi + lo) / 2;
    lo = mid - minSpan / 2;
    hi = mid + minSpan / 2;
  }
  const pad = (hi - lo) * 0.12;
  return [lo - pad, hi + pad];
}

function Mini({
  title,
  values,
  leads,
  range,
  fmt,
  color,
  hover,
  cursorX,
  fill,
}: {
  title: string;
  values: number[];
  leads: number[];
  range: [number, number];
  fmt: (v: number) => string;
  color: string;
  hover: number | null;
  cursorX: number | null;
  fill: boolean;
}) {
  const x = (h: number) => PAD_L + (h / 24) * (W - PAD_L - PAD_R);
  const y = (v: number) => PAD_T + (1 - (v - range[0]) / (range[1] - range[0])) * (H - PAD_T - PAD_B);
  const pts = values.map((v, i) => (Number.isFinite(v) ? `${x(leads[i]).toFixed(1)},${y(v).toFixed(1)}` : null)).filter(Boolean);
  const line = pts.length ? `M${pts.join('L')}` : '';
  const area = pts.length ? `${line}L${x(leads[leads.length - 1])},${H - PAD_B}L${x(leads[0])},${H - PAD_B}Z` : '';
  const ticks = [range[0] + (range[1] - range[0]) * 0.15, range[0] + (range[1] - range[0]) * 0.85];
  const hv = hover !== null ? values[hover] : null;
  return (
    <div>
      <div className="flex items-baseline justify-between px-0.5 pb-0.5">
        <span className="text-[10px] tracking-[0.14em] text-ink-2 uppercase">{title}</span>
        <span className="num text-[11px] text-ink-0">{hv !== null && Number.isFinite(hv) ? fmt(hv) : ''}</span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} className="block w-full" role="img" aria-label={`${title} along the next 24 hours of the track`}>
        {ticks.map((tv) => (
          <g key={tv}>
            <line x1={PAD_L} x2={W - PAD_R} y1={y(tv)} y2={y(tv)} stroke="var(--color-line)" strokeWidth="1" />
            <text x={PAD_L - 4} y={y(tv) + 3} textAnchor="end" className="chart-tick">
              {fmt(tv).replace(/ .*/, '')}
            </text>
          </g>
        ))}
        {fill && area && <path d={area} fill={color} opacity="0.12" />}
        {line && <path d={line} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />}
        {cursorX !== null && (
          <line x1={x(cursorX)} x2={x(cursorX)} y1={PAD_T - 4} y2={H - PAD_B} stroke="var(--color-amber)" strokeWidth="1.5" strokeDasharray="2 2" />
        )}
        {hover !== null && (
          <>
            <line x1={x(leads[hover])} x2={x(leads[hover])} y1={PAD_T - 4} y2={H - PAD_B} stroke="var(--color-ink-2)" strokeWidth="1" />
            {hv !== null && Number.isFinite(hv) && (
              <circle cx={x(leads[hover])} cy={y(hv)} r="4" fill={color} stroke="var(--color-surface)" strokeWidth="2" />
            )}
          </>
        )}
      </svg>
    </div>
  );
}

export default function TrackChart({ series, unit, cursorLeadH, color }: Props) {
  const [hover, setHover] = useState<number | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const leads = series.map((s) => s.leadH);
  const wind = useMemo(() => series.map((s) => fromMph(s.wind, unit)), [series, unit]);
  const pres = useMemo(() => series.map((s) => s.pressure), [series]);
  const wr = useMemo(() => niceRange(wind, unit === 'ms' ? 4 : 8), [wind, unit]);
  const pr = useMemo(() => niceRange(pres, 4), [pres]);
  if (series.length < 2) return <div className="py-4 text-center text-[11px] text-ink-3">Track forecast unavailable.</div>;

  const onMove = (e: PointerEvent) => {
    const r = ref.current!.getBoundingClientRect();
    const fx = ((e.clientX - r.left) / r.width) * W;
    const h = ((fx - PAD_L) / (W - PAD_L - PAD_R)) * 24;
    let best = 0;
    leads.forEach((l, i) => {
      if (Math.abs(l - h) < Math.abs(leads[best] - h)) best = i;
    });
    setHover(best);
  };
  const u = unitLabel(unit);
  const hs = hover !== null ? series[hover] : null;
  return (
    <div ref={ref} className="relative select-none" onPointerMove={onMove} onPointerLeave={() => setHover(null)}>
      <Mini
        title={`Max wind near eye (${u})`}
        values={wind}
        leads={leads}
        range={wr}
        fmt={(v) => `${v.toFixed(unit === 'ms' ? 1 : 0)} ${u}`}
        color={color}
        hover={hover}
        cursorX={cursorLeadH}
        fill
      />
      <div className="h-1.5" />
      <Mini
        title="Central pressure (hPa)"
        values={pres}
        leads={leads}
        range={pr}
        fmt={(v) => `${v.toFixed(1)} hPa`}
        color="var(--color-ink-1)"
        hover={hover}
        cursorX={cursorLeadH}
        fill={false}
      />
      <div className="num mt-1 flex justify-between pl-[10%] text-[9.5px] text-ink-3">
        {[0, 6, 12, 18, 24].map((h) => (
          <span key={h}>{h === 0 ? 'T+0' : `+${h}h`}</span>
        ))}
      </div>
      {hs && (
        <div className="num pointer-events-none mt-1 rounded border border-line bg-black/40 px-2 py-1 text-[10.5px] text-ink-1">
          +{hs.leadH}h · {fmtTime(hs.t, true)} · gust {Number.isFinite(hs.gust) ? `${fromMph(hs.gust, unit).toFixed(0)} ${u}` : '—'}
        </div>
      )}
    </div>
  );
}
