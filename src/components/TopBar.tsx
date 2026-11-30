import { useEffect, useRef, useState } from 'react';
import { Crosshair, Loader2, MapPin, RefreshCw, Search, X } from 'lucide-react';
import { geocode, type GeoResult } from '../api/feeds';
import { LEVEL_INFO, LEVELS, type LevelKey } from '../lib/grid';
import { parseLatLon, type RadarMode } from '../lib/urlState';
import { fmtAgo, fmtLatLon } from '../lib/format';
import { FEED_LABELS, type FeedKey, type FeedStatus } from '../hooks/useFeeds';
import { Segmented } from './ui';
import { useCssVarHeight } from '../hooks/useCssVarHeight';

interface Props {
  level: LevelKey;
  onLevel: (l: LevelKey) => void;
  showStates: boolean;
  onShowStates: (v: boolean) => void;
  radar: RadarMode;
  onRadar: (r: RadarMode) => void;
  plumeOn: boolean;
  onPlume: () => void;
  showAq: boolean;
  onShowAq: (v: boolean) => void;
  status: Record<FeedKey, FeedStatus>;
  now: number;
  onRefresh: () => void;
  onJump: (lat: number, lon: number, label: string) => void;
  onLock: (lat: number, lon: number, label: string) => void;
}

interface Hit {
  key: string;
  lat: number;
  lon: number;
  title: string;
  sub: string;
}

function SearchBox({ onJump, onLock }: Pick<Props, 'onJump' | 'onLock'>) {
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<Hit[]>([]);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [sel, setSel] = useState(0);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const text = q.trim();
    setErr('');
    if (!text) {
      setBusy(false);
      setHits([]);
      return;
    }
    const coord = parseLatLon(text);
    if (coord) {
      setBusy(false);
      setHits([{ key: 'coord', ...coord, title: fmtLatLon(coord.lat, coord.lon), sub: 'Exact coordinate' }]);
      setSel(0);
      return;
    }
    if (text.length < 2) {
      setBusy(false);
      return;
    }
    const ctl = new AbortController();
    const id = setTimeout(() => {
      setBusy(true);
      geocode(text, ctl.signal)
        .then((r: GeoResult[]) => {
          if (ctl.signal.aborted) return;
          setHits(
            r.map((g) => ({
              key: String(g.id),
              lat: g.latitude,
              lon: g.longitude,
              title: g.name,
              sub: [g.admin1, g.country_code].filter(Boolean).join(', '),
            })),
          );
          setSel(0);
          if (!r.length) setErr('No places found');
        })
        .catch((e: Error) => !ctl.signal.aborted && setErr(`Search failed: ${e.message}`))
        .finally(() => !ctl.signal.aborted && setBusy(false));
    }, 280);
    return () => {
      clearTimeout(id);
      ctl.abort();
    };
  }, [q]);

  useEffect(() => {
    const onDoc = (e: MouseEvent) => {
      if (!boxRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, []);

  const label = (h: Hit) => (h.key === 'coord' ? h.title : `${h.title}${h.sub ? `, ${h.sub}` : ''}`);
  const choose = (h: Hit, lock: boolean) => {
    (lock ? onLock : onJump)(h.lat, h.lon, label(h));
    setOpen(false);
  };

  return (
    <div ref={boxRef} className="relative min-w-0 flex-1">
      <div className="search-field">
        {busy ? <Loader2 size={15} className="animate-spin text-cyan" /> : <Search size={15} className="text-ink-3" />}
        <input
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') setSel((s) => Math.min(hits.length - 1, s + 1));
            else if (e.key === 'ArrowUp') setSel((s) => Math.max(0, s - 1));
            else if (e.key === 'Enter' && hits[sel]) choose(hits[sel], e.shiftKey);
            else if (e.key === 'Escape') setOpen(false);
          }}
          placeholder="City, place or lat, lon (e.g. 40.80, -91.26)"
          aria-label="Search places or coordinates"
          className="min-w-0 flex-1 bg-transparent text-[13px] text-ink-0 outline-none placeholder:text-ink-3"
        />
        {q && (
          <button type="button" onClick={() => setQ('')} className="text-ink-3 hover:text-ink-0" aria-label="Clear search">
            <X size={14} />
          </button>
        )}
      </div>
      {open && (hits.length > 0 || err) && (
        <div className="hud-panel absolute top-full right-0 left-0 z-30 mt-1.5 overflow-hidden p-1">
          {err && <div className="px-3 py-2 text-[12px] text-amber">{err}</div>}
          {hits.map((h, i) => (
            <div
              key={h.key}
              className={`flex items-center gap-2 rounded-md px-2 py-1.5 ${i === sel ? 'bg-cyan/10' : 'hover:bg-white/5'}`}
              onMouseEnter={() => setSel(i)}
            >
              <button type="button" className="flex min-w-0 flex-1 items-center gap-2 text-left" onClick={() => choose(h, false)}>
                <MapPin size={14} className="shrink-0 text-cyan" />
                <span className="min-w-0">
                  <span className="block truncate text-[13px] text-ink-0">{h.title}</span>
                  <span className="num block truncate text-[11px] text-ink-3">
                    {h.sub} · {fmtLatLon(h.lat, h.lon)}
                  </span>
                </span>
              </button>
              <button type="button" className="btn-chip" onClick={() => choose(h, true)} title="Lock storm eye here (Shift+Enter)">
                <Crosshair size={12} /> LOCK
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

const DOT: Record<FeedStatus['state'], string> = {
  idle: 'bg-ink-3',
  loading: 'bg-cyan animate-pulse',
  ok: 'bg-emerald',
  error: 'bg-crimson',
};

function UpdatedAgo({ updated, fallbackNow }: { updated: number | null; fallbackNow: number }) {
  const [tick, setTick] = useState(fallbackNow);
  useEffect(() => {
    const id = setInterval(() => {
      if (!document.hidden) setTick(Date.now());
    }, 1000);
    return () => clearInterval(id);
  }, []);
  const now = Math.max(tick, fallbackNow);
  return (
    <span className="num hidden text-[11px] whitespace-nowrap text-ink-2 sm:inline" aria-live="polite">
      Updated {fmtAgo(updated, now)}
    </span>
  );
}

export default function TopBar({
  level,
  onLevel,
  showStates,
  onShowStates,
  radar,
  onRadar,
  plumeOn,
  onPlume,
  showAq,
  onShowAq,
  status,
  now,
  onRefresh,
  onJump,
  onLock,
}: Props) {
  const allKeys = Object.keys(FEED_LABELS) as FeedKey[];
  // Lazy feeds (eye grid, plume-only ensemble + airport winds) show only once active.
  const lazy = (k: FeedKey) => k === 'micro' || k === 'ensemble' || k === 'asos';
  const keys = allKeys.filter((k) => k !== 'rainviewer' && k !== 'plume' && k !== 'aq' && (!lazy(k) || status[k].state !== 'idle'));
  const updated = Math.max(...allKeys.map((k) => status[k].updatedAt ?? 0)) || null;
  const anyLoading = allKeys.some((k) => status[k].state === 'loading');
  const barRef = useCssVarHeight<HTMLDivElement>('--top-offset', 14);
  return (
    <div ref={barRef} className="pointer-events-none absolute inset-x-0 top-0 z-20 flex justify-center px-3 pt-3">
      <div className="hud-panel pointer-events-auto flex w-full max-w-[1120px] flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2">
        <div className="flex items-center gap-2 pr-1">
          <div className="brand-mark" aria-hidden="true" />
          <div className="leading-none">
            <div className="text-[13px] font-bold tracking-[0.2em] text-ink-0">STORMEYE</div>
            <div className="num mt-0.5 text-[9.5px] tracking-[0.25em] text-cyan">WIND OPS · US</div>
          </div>
        </div>
        <SearchBox onJump={onJump} onLock={onLock} />
        <Segmented
          ariaLabel="Altitude level"
          size="sm"
          value={level}
          onChange={onLevel}
          options={LEVELS.map((l) => ({ value: l, label: LEVEL_INFO[l].short, title: `${LEVEL_INFO[l].label} — ${LEVEL_INFO[l].desc}` }))}
        />
        <button
          type="button"
          role="switch"
          aria-checked={showStates}
          aria-label="US state boundaries"
          title="Toggle US state boundaries (B)"
          onClick={() => onShowStates(!showStates)}
          className={`states-pill ${showStates ? 'on' : ''}`}
        >
          <span className="states-dot" aria-hidden="true" />
          STATES
        </button>
        <button
          type="button"
          role="switch"
          aria-checked={radar === 'loop'}
          aria-label="Animate the two-hour radar loop"
          title={`RADAR LOOP — animate the last 2 hours of RainViewer radar; future timeline uses GFS rain/cloud cells · ${status.rainviewer.state}${
            status.rainviewer.detail ? ` · ${status.rainviewer.detail}` : ''
          }`}
          onClick={() => onRadar(radar === 'loop' ? 'off' : 'loop')}
          className={`states-pill ${radar === 'loop' ? 'on' : ''}`}
        >
          <span className={`h-1.5 w-1.5 rounded-full ${DOT[status.rainviewer.state]}`} aria-hidden="true" />
          RADAR LOOP
        </button>
        <button
          type="button"
          role="switch"
          aria-checked={plumeOn}
          aria-label="Show the IAAAP plume animation"
          title={`PLUME — turn on the IAAAP layer and start the 7-day drift animation · ${status.plume.state}${
            status.plume.detail ? ` · ${status.plume.detail}` : ''
          }`}
          onClick={onPlume}
          className={`states-pill ${plumeOn ? 'on' : ''}`}
        >
          <span className={`h-1.5 w-1.5 rounded-full ${DOT[status.plume.state]}`} aria-hidden="true" />
          PLUME
        </button>
        <button
          type="button"
          role="switch"
          aria-checked={showAq}
          aria-label="Show ground PM2.5 air-quality meters"
          title={`AQ METERS — EPA AirNow monitors + Clarity sensors, coloured by US AQI (A) · ${status.aq.state}${
            status.aq.detail ? ` · ${status.aq.detail}` : ''
          }${status.aq.error ? ` · ${status.aq.error}` : ''}`}
          onClick={() => onShowAq(!showAq)}
          className={`states-pill ${showAq ? 'on' : ''}`}
        >
          <span className={`h-1.5 w-1.5 rounded-full ${DOT[status.aq.state]}`} aria-hidden="true" />
          AQ METERS
        </button>
        <div className="flex items-center gap-2">
          <div className="hidden items-center gap-1.5 lg:flex">
            {keys.map((k) => (
              <span
                key={k}
                className="feed-pill"
                title={`${FEED_LABELS[k]}: ${status[k].state}${status[k].detail ? ` · ${status[k].detail}` : ''}${
                  status[k].error ? ` · ${status[k].error}` : ''
                }${status[k].updatedAt ? ` · ${fmtAgo(status[k].updatedAt, now)}` : ''}`}
              >
                <span className={`h-1.5 w-1.5 rounded-full ${DOT[status[k].state]}`} />
                {FEED_LABELS[k]}
              </span>
            ))}
          </div>
          <UpdatedAgo updated={updated} fallbackNow={now} />
          <button type="button" className="icon-btn" onClick={onRefresh} title="Refresh all feeds now" aria-label="Refresh all feeds">
            <RefreshCw size={15} className={anyLoading ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>
    </div>
  );
}
