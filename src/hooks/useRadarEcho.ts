// Samples radar echo along the model's path, so the plume panel can report
// where precipitation actually was at the moments the model predicts.
//
// Only genuinely time-matched radar is used: the live IEM NEXRAD composite for
// the current moment, and timestamped RainViewer frames (+/-15 min) for recent
// past hours. A past waypoint with no matching frame gets no reading at all.
import { useEffect, useRef, useState } from 'react';
import { positionAt, type TrackPoint } from '../lib/trajectory';
import {
  RAINVIEWER_MAX_ZOOM,
  planEchoSamples,
  sampleRadarEcho,
  templateTileUrl,
  type EchoSample,
  type EchoSource,
  type RadarFrameLike,
} from '../lib/radarEcho';
import { PLUME_MAX_H } from '../lib/plume';

/** Echo sampling disc radius: wide enough to hold a day of drift uncertainty. */
export const ECHO_RADIUS_KM = 80;
/** Radar tiles are cached for 5 min upstream; matching that is free. */
export const ECHO_REFRESH_MS = 5 * 60_000;

export interface RadarEchoReading {
  hour: number;
  timeMs: number;
  at: { lat: number; lon: number };
  /** `live` = current IEM NEXRAD composite; `archive` = timestamped RainViewer frame. */
  source: EchoSource;
  sample: EchoSample;
}

/**
 * Radar echo readings for the current moment plus recent archived hours.
 * Returns an empty list until the release is at least an hour old or while
 * radar tiles are unavailable. Re-samples every ECHO_REFRESH_MS.
 */
export function useRadarEcho(
  track: TrackPoint[] | null,
  startMs: number,
  nowMs: number,
  enabled: boolean,
  radarFrames: readonly RadarFrameLike[] = [],
) {
  const [readings, setReadings] = useState<RadarEchoReading[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const lastKey = useRef<string>('');

  useEffect(() => {
    if (!enabled) return;
    const id = window.setInterval(() => !document.hidden && setTick((x) => x + 1), ECHO_REFRESH_MS);
    return () => clearInterval(id);
  }, [enabled]);

  useEffect(() => {
    const plans = enabled && track?.length ? planEchoSamples(startMs, nowMs, radarFrames, PLUME_MAX_H) : [];
    if (!enabled || !track?.length || !plans.length) {
      lastKey.current = '';
      setReadings([]);
      setError(null);
      setLoading(false);
      return;
    }
    const points = plans.flatMap((p) => {
      const at = positionAt(track, p.timeMs);
      return at ? [{ ...p, at: { lat: at.lat, lon: at.lon } }] : [];
    });
    if (!points.length) {
      setReadings([]);
      return;
    }
    // The live reading keys on its hour position (not the per-minute one) so it
    // re-samples on the 5-min tick, not every minute; `tick` makes that refresh
    // actually happen. Archive readings key on their frame time.
    const keyPos = (p: (typeof points)[number]) => {
      const q = p.source === 'live' ? positionAt(track, startMs + p.hour * 3_600_000) ?? p.at : p.at;
      return `${q.lat.toFixed(2)},${q.lon.toFixed(2)}`;
    };
    const key = `${startMs}:${tick}:${points.map((p) => `${p.source}${p.hour}${p.frame ? `#${p.frame.time}` : ''}@${keyPos(p)}`).join('|')}`;
    if (key === lastKey.current) return;
    lastKey.current = key;

    const ctl = new AbortController();
    let settled = false;
    setLoading(true);
    setError(null);
    Promise.all(
      points.map(async (p) => {
        const sample =
          p.source === 'archive' && p.frame
            ? await sampleRadarEcho(p.at, {
                radiusKm: ECHO_RADIUS_KM,
                maxZoom: RAINVIEWER_MAX_ZOOM,
                tileUrl: templateTileUrl(p.frame.url),
                signal: ctl.signal,
              })
            : await sampleRadarEcho(p.at, { radiusKm: ECHO_RADIUS_KM, signal: ctl.signal });
        return { hour: p.hour, timeMs: p.timeMs, at: p.at, source: p.source, sample };
      }),
    )
      .then((rs) => {
        if (ctl.signal.aborted) return;
        settled = true;
        setReadings(rs);
        setLoading(false);
      })
      .catch((e: Error) => {
        if (ctl.signal.aborted) return;
        settled = true;
        lastKey.current = '';
        setReadings([]);
        setError(e.message);
        setLoading(false);
      });
    return () => {
      ctl.abort();
      // Aborted mid-flight (e.g. by the minute clock): let the next run refetch
      // instead of matching the key and waiting forever on a dead request.
      if (!settled && lastKey.current === key) lastKey.current = '';
    };
  }, [enabled, track, startMs, nowMs, tick, radarFrames]);

  return { readings, loading, error };
}
