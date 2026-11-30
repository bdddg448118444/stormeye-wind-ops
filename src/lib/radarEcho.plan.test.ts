// Accuracy-pass regressions: live NEXRAD is only read for "now"; past hours
// need a genuinely time-matched RainViewer frame.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ARCHIVE_MATCH_MS,
  RAINVIEWER_MAX_ZOOM,
  matchRadarFrame,
  planEchoSamples,
  sampleRadarEcho,
  templateTileUrl,
} from './radarEcho';

const HOUR = 3_600_000;
const MIN = 60_000;
const START = Date.UTC(2026, 10, 25, 15);
const NOW = START + 10 * HOUR + 20 * MIN;
const frame = (ms: number) => ({ time: ms, url: `https://tilecache.rainviewer.com/v2/radar/${ms / 1000}/256/{z}/{x}/{y}/2/1_1.png` });

describe('planEchoSamples', () => {
  it('reads live NEXRAD only for now, never for a past waypoint', () => {
    const plans = planEchoSamples(START, NOW, [], 168);
    expect(plans).toEqual([{ hour: 10, timeMs: NOW, source: 'live' }]);
  });

  it('adds past hours only when a RainViewer frame is within +/-15 min', () => {
    const frames = [frame(START + 9 * HOUR + 5 * MIN), frame(START + 10 * HOUR + 20 * MIN)];
    const plans = planEchoSamples(START, NOW, frames, 168);
    const archive = plans.filter((p) => p.source === 'archive');
    // +9h matches (5 min off); +10h's nearest frame is 20 min off, so it gets
    // no archive reading (the live tile covers now instead).
    expect(archive).toHaveLength(1);
    expect(archive[0].hour).toBe(9);
    expect(archive[0].timeMs).toBe(frames[0].time);
    expect(archive[0].frame).toBe(frames[0]);
    expect(plans.filter((p) => p.source === 'live')).toHaveLength(1);
  });

  it('ignores frames older than the ~2 h RainViewer loop window', () => {
    const plans = planEchoSamples(START, NOW, [frame(START + 7 * HOUR)], 168);
    expect(plans.every((p) => p.source === 'live')).toBe(true);
  });

  it('returns nothing in the first hour', () => {
    expect(planEchoSamples(START, START + 40 * MIN, [frame(START + 30 * MIN)], 168)).toEqual([]);
  });

  it('stops live sampling past the model horizon', () => {
    const now = START + 170 * HOUR;
    const plans = planEchoSamples(START, now, [frame(START + 168 * HOUR)], 168);
    expect(plans.map((p) => [p.source, p.hour])).toEqual([['archive', 168]]);
  });

  it('matches the nearest frame inside the tolerance only', () => {
    const fs = [frame(1000 * MIN), frame(1010 * MIN), frame(1020 * MIN)];
    expect(matchRadarFrame(fs, 1012 * MIN)?.time).toBe(1010 * MIN);
    expect(matchRadarFrame(fs, 1020 * MIN + ARCHIVE_MATCH_MS + 1)).toBeNull();
  });
});

describe('tile sources', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('fills a {z}/{x}/{y} template', () => {
    expect(templateTileUrl('https://h/p/256/{z}/{x}/{y}/2/1_1.png')(6, 15, 23)).toBe('https://h/p/256/6/15/23/2/1_1.png');
  });

  it('samples through the supplied tile URL and clamps to the source max zoom', async () => {
    class FakeCanvas {
      constructor(
        public width: number,
        public height: number,
      ) {}
      getContext() {
        return { putImageData() {}, drawImage() {}, getImageData: () => ({ data: new Uint8ClampedArray(4), width: 1, height: 1 }) };
      }
    }
    const urls: string[] = [];
    vi.stubGlobal('OffscreenCanvas', FakeCanvas);
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url);
      throw new Error('offline');
    });
    await expect(
      sampleRadarEcho({ lat: 41, lon: -91 }, { zoom: 9, maxZoom: RAINVIEWER_MAX_ZOOM, tileUrl: (z, x, y) => `rv/${z}/${x}/${y}` }),
    ).rejects.toThrow('offline');
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.every((u) => u.startsWith(`rv/${RAINVIEWER_MAX_ZOOM}/`))).toBe(true);
  });

  it('defaults to live IEM NEXRAD tiles', async () => {
    const urls: string[] = [];
    vi.stubGlobal('OffscreenCanvas', class {
      getContext() {
        return { putImageData() {}, drawImage() {}, getImageData: () => ({ data: new Uint8ClampedArray(4) }) };
      }
    });
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url);
      throw new Error('offline');
    });
    await expect(sampleRadarEcho({ lat: 41, lon: -91 })).rejects.toThrow('offline');
    expect(urls.every((u) => u.startsWith('https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/nexrad-n0q-900913/'))).toBe(true);
  });
});
