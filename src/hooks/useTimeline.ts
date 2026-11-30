// Timeline from -2 h to +24 h around "now", with smooth playback.
import { useCallback, useEffect, useRef, useState } from 'react';

export const TIMELINE_MIN = -120;
export const TIMELINE_MAX = 24 * 60;
export const PLAY_SPEEDS = [1, 2, 4] as const;
export type PlaySpeed = (typeof PLAY_SPEEDS)[number];
/** Timeline minutes advanced per real second at 1x. */
const MIN_PER_SEC = 50;

export function useTimeline() {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [offsetMin, setOffsetMin] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<PlaySpeed>(1);
  const offsetRef = useRef(offsetMin);
  offsetRef.current = offsetMin;

  // Keep "now" current.
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);

  // Smooth playback, throttled to ~25 state updates per second.
  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    let last = performance.now();
    let acc = 0;
    const loop = (t: number) => {
      const dt = Math.min(250, t - last);
      last = t;
      acc += dt;
      if (acc >= 40) {
        let next = offsetRef.current + (acc / 1000) * MIN_PER_SEC * speed;
        if (next > TIMELINE_MAX) next = TIMELINE_MIN;
        acc = 0;
        setOffsetMin(next);
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [playing, speed]);

  const scrub = useCallback((min: number) => {
    setOffsetMin(Math.max(TIMELINE_MIN, Math.min(TIMELINE_MAX, min)));
  }, []);

  const goLive = useCallback(() => {
    setPlaying(false);
    setNowMs(Date.now());
    setOffsetMin(0);
  }, []);

  const isLive = Math.abs(offsetMin) < 0.5;
  return {
    nowMs,
    offsetMin,
    t: nowMs + offsetMin * 60_000,
    playing,
    setPlaying,
    speed,
    setSpeed,
    scrub,
    goLive,
    isLive,
  };
}
