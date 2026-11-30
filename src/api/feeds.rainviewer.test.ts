// RainViewer index parsing: only https rainviewer.com hosts and plain frame
// paths ever become radar tile URLs.
import { describe, expect, it } from 'vitest';
import { isNwsZoneUrl, parseRainViewerFrames } from './feeds';

const ok = {
  host: 'https://tilecache.rainviewer.com',
  radar: { past: [{ time: 1_764_000_000, path: '/v2/radar/1764000000' }, { time: 1_764_000_600, path: '/v2/radar/a1b2c3' }] },
};

describe('parseRainViewerFrames', () => {
  it('builds tile templates from a normal index', () => {
    const frames = parseRainViewerFrames(ok);
    expect(frames).toHaveLength(2);
    expect(frames[0]).toEqual({
      time: 1_764_000_000_000,
      url: 'https://tilecache.rainviewer.com/v2/radar/1764000000/256/{z}/{x}/{y}/2/1_1.png',
    });
  });

  it('rejects any host that is not https rainviewer.com', () => {
    for (const host of ['http://tilecache.rainviewer.com', 'https://evil.example', 'https://rainviewer.com.evil.example', 'javascript:alert(1)//rainviewer.com', '']) {
      expect(parseRainViewerFrames({ ...ok, host })).toEqual([]);
    }
  });

  it('drops frames with odd paths or times and survives junk', () => {
    const frames = parseRainViewerFrames({
      host: ok.host,
      radar: {
        past: [
          { time: 1, path: '//evil.example/x' },
          { time: 2, path: '/v2/radar/../x?y=1' },
          { time: Number.NaN, path: '/v2/radar/1' },
          { time: 3, path: '/v2/radar/3' },
          null,
        ],
      },
    });
    expect(frames.map((f) => f.time)).toEqual([3000]);
    expect(parseRainViewerFrames(null)).toEqual([]);
    expect(parseRainViewerFrames({ host: ok.host })).toEqual([]);
  });
});

describe('isNwsZoneUrl', () => {
  it('accepts canonical NWS zone URLs and rejects traversal, queries or foreign hosts', () => {
    expect(isNwsZoneUrl('https://api.weather.gov/zones/county/IAC057')).toBe(true);
    expect(isNwsZoneUrl('https://api.weather.gov/zones/forecast/IAZ089')).toBe(true);
    expect(isNwsZoneUrl('https://api.weather.gov/zones/fire/AKZ844')).toBe(true);
    expect(isNwsZoneUrl('http://api.weather.gov/zones/county/IAC057')).toBe(false);
    expect(isNwsZoneUrl('https://api.weather.gov/zones/../../points/40,-91')).toBe(false);
    expect(isNwsZoneUrl('https://api.weather.gov/zones/county/IAC057?x=1')).toBe(false);
    expect(isNwsZoneUrl('https://evil.example/zones/county/IAC057')).toBe(false);
    expect(isNwsZoneUrl(null)).toBe(false);
  });
});
