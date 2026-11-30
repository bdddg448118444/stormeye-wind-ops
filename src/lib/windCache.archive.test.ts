// Release-day plume wind archive: keys, the dedicated 90-day store, frozen
// observations, and the offline export / import case file.
import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildPlumeCaseFile,
  clearWindMemCacheForTests,
  hasCacheEntry,
  importPlumeCaseFile,
  listPlumeArchives,
  loadPlumeArchive,
  MAX_FROZEN_ANCHORS,
  mergeFrozenAnchors,
  parsePlumeCaseFile,
  PLUME_ARCHIVE_CACHE_NAME,
  PLUME_ARCHIVE_TTL_MS,
  plumeArchiveDate,
  plumeArchiveExpiresAt,
  plumeArchiveKey,
  plumeArchiveWindow,
  plumeCaseFileName,
  savePlumeArchive,
  updatePlumeArchiveObs,
  type PlumeArchive,
  type PlumeArchiveRecord,
} from './windCache';
import type { ObsAnchor } from './correction';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const RELEASE = Date.UTC(2026, 10, 25, 15);
const SOURCE = { lat: 40.83, lon: -91.28, label: 'IAAAP · Middletown, IA' };

function anchor(hour: number, kind: ObsAnchor['kind'] = 'radar', label = `echo +${hour}h`): ObsAnchor {
  return {
    kind,
    label,
    timeMs: RELEASE + hour * HOUR,
    group: kind,
    obs: { lat: 40 - hour * 0.05, lon: -91 + hour * 0.02 },
    model: { lat: 40, lon: -91 },
    weight: 0.5,
    maxKm: 50,
    obsKm: 12,
    bearing: 180,
  };
}

function record(savedAt = Date.now(), extra: Partial<PlumeArchiveRecord> = {}): PlumeArchiveRecord {
  const time = ['2026-11-25T00:00', '2026-11-25T01:00'];
  const loc = { utc_offset_seconds: 0, hourly: { time, wind_speed_10m: [5, 6], wind_direction_10m: [40, 45] } };
  return {
    v: 1,
    savedAt,
    national: { lats: [40, 41], lons: [-92, -91], raw: [loc, loc, loc, loc] },
    micro: null,
    ...extra,
  };
}

describe('plume archive keys', () => {
  it('keys by the UTC release date', () => {
    expect(plumeArchiveKey(Date.UTC(2026, 10, 25, 15))).toBe('gfs:plume:archive:2026-11-25');
    expect(plumeArchiveKey(Date.UTC(2026, 10, 25, 23, 59))).toBe('gfs:plume:archive:2026-11-25');
    expect(plumeArchiveKey(Date.UTC(2026, 10, 26, 0, 1))).toBe('gfs:plume:archive:2026-11-26');
    expect(plumeArchiveDate('gfs:plume:archive:2026-11-25')).toBe('2026-11-25');
    expect(plumeArchiveDate('gfs:conus:24h')).toBeNull();
  });

  it('keeps the whole release day plus the drift horizon', () => {
    const w = plumeArchiveWindow(Date.UTC(2026, 10, 25, 15), 168);
    expect(w.fromMs).toBe(Date.UTC(2026, 10, 25) - 2 * HOUR);
    expect(w.toMs).toBe(Date.UTC(2026, 10, 26) + 168 * HOUR);
  });

  it('uses a dedicated archive bucket, separate from the rolling wind cache', () => {
    expect(PLUME_ARCHIVE_CACHE_NAME).toBe('stormeye-plume-archives-v1');
    expect(PLUME_ARCHIVE_TTL_MS).toBe(90 * DAY);
  });
});

describe('plume archive storage', () => {
  beforeEach(() => clearWindMemCacheForTests());

  it('round-trips a legacy v1 archive and reports its presence', async () => {
    const key = plumeArchiveKey(RELEASE);
    expect(await hasCacheEntry(key)).toBe(false);
    const a: PlumeArchive = record();
    await savePlumeArchive(key, a);
    expect(await hasCacheEntry(key)).toBe(true);
    // Saved with the default 90-day expiry stamped on.
    expect(await loadPlumeArchive(key)).toEqual({ ...a, expiresAt: a.savedAt + 90 * DAY });
  });

  it('rejects a missing or malformed archive', async () => {
    expect(await loadPlumeArchive('gfs:plume:archive:1999-01-01')).toBeNull();
    await savePlumeArchive('bad', { v: 3 } as unknown as PlumeArchive);
    expect(await loadPlumeArchive('bad')).toBeNull();
  });

  it('serves an archive for 90 days, then expires it', async () => {
    const key = plumeArchiveKey(RELEASE);
    const savedAt = RELEASE + 2 * HOUR;
    await savePlumeArchive(key, record(savedAt));
    expect(await loadPlumeArchive(key, savedAt + 30 * DAY)).not.toBeNull();
    expect(await loadPlumeArchive(key, savedAt + 89 * DAY)).not.toBeNull();
    expect(await loadPlumeArchive(key, savedAt + 91 * DAY)).toBeNull();
    expect(plumeArchiveExpiresAt({ savedAt })).toBe(savedAt + 90 * DAY);
    expect(plumeArchiveExpiresAt({ savedAt, expiresAt: 5 })).toBe(5);
  });

  it('lists stored archives with their frozen-observation status', async () => {
    const now = Date.now();
    await savePlumeArchive(plumeArchiveKey(RELEASE), record(now, { v: 2, releaseMs: RELEASE, source: SOURCE }));
    await savePlumeArchive(plumeArchiveKey(RELEASE - 3 * DAY), record(now));
    const list = await listPlumeArchives(now);
    expect(list.map((m) => m.date)).toEqual(['2026-11-25', '2026-11-22']);
    expect(list[0].releaseMs).toBe(RELEASE);
    expect(list[0].hasObs).toBe(false);
    expect(list[0].expired).toBe(false);
    expect(list[1].releaseMs).toBeNull();
  });
});

describe('observation freeze', () => {
  beforeEach(() => clearWindMemCacheForTests());

  it('merges anchors by kind + hour + label, newest wins, sorted by time', () => {
    const a = anchor(3);
    const a2 = { ...anchor(3), obsKm: 30 };
    const merged = mergeFrozenAnchors([anchor(5), a], [a2, anchor(1, 'alert', 'Air Quality Alert')]);
    expect(merged.map((x) => x.timeMs)).toEqual([1, 3, 5].map((h) => RELEASE + h * HOUR));
    expect(merged[1].obsKm).toBe(30);
    const many = Array.from({ length: MAX_FROZEN_ANCHORS + 10 }, (_, i) => anchor(i));
    const capped = mergeFrozenAnchors([], many);
    expect(capped).toHaveLength(MAX_FROZEN_ANCHORS);
    expect(capped[capped.length - 1].timeMs).toBe(RELEASE + (MAX_FROZEN_ANCHORS + 9) * HOUR);
  });

  it('freezes anchors and the airport bias into an existing archive (v2), accumulating over the week', async () => {
    const key = plumeArchiveKey(RELEASE);
    expect(await updatePlumeArchiveObs(key, { anchors: [anchor(2)], savedAt: 1 })).toBe(false);
    await savePlumeArchive(key, record());
    const bias = { biasU: 1.2, biasV: -0.4, stationCount: 4, nowMs: RELEASE + 20 * HOUR };
    expect(await updatePlumeArchiveObs(key, { anchors: [anchor(2)], asosBias: bias, savedAt: 2, source: SOURCE })).toBe(true);
    // A later freeze no longer sees the +2h radar frame (aged out of the loop) and has no bias.
    expect(await updatePlumeArchiveObs(key, { anchors: [anchor(9)], asosBias: null, savedAt: 3 })).toBe(true);
    const a = await loadPlumeArchive(key);
    expect(a?.v).toBe(2);
    expect(a?.savedObs?.anchors.map((x) => x.timeMs)).toEqual([RELEASE + 2 * HOUR, RELEASE + 9 * HOUR]);
    expect(a?.savedObs?.asosBias).toEqual(bias);
    expect(a?.savedObs?.savedAt).toBe(3);
    // The wind cube is untouched.
    expect(a?.national.raw).toHaveLength(4);
    const [meta] = await listPlumeArchives();
    expect(meta.hasObs).toBe(true);
    expect(meta.anchorCount).toBe(2);
    expect(meta.hasAsosBias).toBe(true);
  });
});

describe('case file export / import', () => {
  beforeEach(() => clearWindMemCacheForTests());

  it('names the file by the UTC release date', () => {
    expect(plumeCaseFileName(RELEASE)).toBe('stormeye-case-2026-11-25.json');
  });

  it('round-trips wind cube, frozen observations, source and release time through JSON', async () => {
    const savedObs = {
      anchors: [anchor(2), anchor(4, 'alert', 'Air Quality Alert')],
      asosBias: { biasU: 0.8, biasV: 0.1, stationCount: 3, nowMs: RELEASE + 30 * HOUR },
      savedAt: RELEASE + 31 * HOUR,
    };
    const file = buildPlumeCaseFile(record(RELEASE + HOUR, { savedObs }), RELEASE, SOURCE, RELEASE + 40 * DAY);
    expect(file.kind).toBe('stormeye-plume-case');
    expect(file.key).toBe('gfs:plume:archive:2026-11-25');
    const text = JSON.stringify(file);
    const parsed = parsePlumeCaseFile(JSON.parse(text));
    expect(parsed?.releaseMs).toBe(RELEASE);
    expect(parsed?.source).toEqual(SOURCE);
    expect(parsed?.archive.v).toBe(2);
    expect(parsed?.archive.national.lats).toEqual([40, 41]);
    expect(parsed?.archive.savedObs?.anchors).toEqual(savedObs.anchors);
    expect(parsed?.archive.savedObs?.asosBias).toEqual(savedObs.asosBias);

    // Import long after the original 90 days: it gets a fresh 90-day local life.
    const importAt = RELEASE + 200 * DAY;
    const imported = await importPlumeCaseFile(JSON.parse(text), importAt);
    expect(imported?.key).toBe(plumeArchiveKey(RELEASE));
    const stored = await loadPlumeArchive(plumeArchiveKey(RELEASE), importAt + 10 * DAY);
    expect(stored?.expiresAt).toBe(importAt + 90 * DAY);
    expect(stored?.savedObs?.anchors).toHaveLength(2);
    expect(stored?.releaseMs).toBe(RELEASE);
  });

  it('rejects files that are not valid StormEye cases', async () => {
    const good = buildPlumeCaseFile(record(), RELEASE, SOURCE);
    const bad = (patch: (f: Record<string, unknown>) => void) => {
      const f = JSON.parse(JSON.stringify(good)) as Record<string, unknown>;
      patch(f);
      return parsePlumeCaseFile(f);
    };
    expect(parsePlumeCaseFile(null)).toBeNull();
    expect(parsePlumeCaseFile('{"kind":"stormeye-plume-case"}')).toBeNull();
    expect(bad((f) => (f.kind = 'something-else'))).toBeNull();
    expect(bad((f) => (f.v = 99))).toBeNull();
    expect(bad((f) => (f.releaseMs = 'yesterday'))).toBeNull();
    expect(bad((f) => (f.key = 'gfs:conus:24h'))).toBeNull();
    expect(bad((f) => (f.source = { lat: 140, lon: 0 }))).toBeNull();
    // Point count must match the axes.
    expect(bad((f) => ((f.archive as PlumeArchiveRecord).national.raw = []))).toBeNull();
    expect(bad((f) => ((f.archive as PlumeArchiveRecord).national.lats = [40, 'x' as unknown as number]))).toBeNull();
    expect(bad((f) => ((f.archive as PlumeArchiveRecord).national.raw[0] = { hourly: { time: 'nope' } }))).toBeNull();
    expect(await importPlumeCaseFile({ kind: 'nope' })).toBeNull();
    expect(await hasCacheEntry(plumeArchiveKey(RELEASE))).toBe(false);
  });

  it('drops malformed observations but keeps the wind', () => {
    const f = JSON.parse(JSON.stringify(buildPlumeCaseFile(record(), RELEASE, SOURCE))) as {
      archive: Record<string, unknown>;
    };
    f.archive.savedObs = {
      anchors: [anchor(2), { kind: 'radar', timeMs: 'x' }, { ...anchor(3), kind: 'rumour' }, '<script>'],
      asosBias: { biasU: 'big' },
      savedAt: 5,
    };
    const parsed = parsePlumeCaseFile(f);
    expect(parsed).not.toBeNull();
    expect(parsed?.archive.savedObs?.anchors).toHaveLength(1);
    expect(parsed?.archive.savedObs?.asosBias).toBeNull();
  });

  it('strips unexpected properties and rejects non-numeric hourly values in imported cases', () => {
    const f = JSON.parse(JSON.stringify(buildPlumeCaseFile(record(), RELEASE, SOURCE))) as {
      archive: PlumeArchiveRecord;
    };
    const first = f.archive.national.raw[0] as Record<string, unknown>;
    first.evilExtra = '<script>alert(1)</script>';
    (first.hourly as Record<string, unknown>)['bad-key'] = [1, 2];
    const parsed = parsePlumeCaseFile(f);
    expect(parsed).not.toBeNull();
    const cleaned = parsed!.archive.national.raw[0] as Record<string, unknown>;
    expect('evilExtra' in cleaned).toBe(false);
    expect('bad-key' in (cleaned.hourly as Record<string, unknown>)).toBe(false);

    // Non-numeric hourly payload must be rejected outright.
    (first.hourly as Record<string, unknown>).wind_speed_10m = ['<img onerror=1>', 5];
    expect(parsePlumeCaseFile(f)).toBeNull();
  });

  it('rejects unparseable timestamps, non-ascending axes, mismatched point series and prototype keys', () => {
    const base = buildPlumeCaseFile(record(), RELEASE, SOURCE);
    const mutate = (fn: (f: PlumeArchiveRecord['national']) => void) => {
      const copy = JSON.parse(JSON.stringify(base)) as { archive: PlumeArchiveRecord };
      fn(copy.archive.national);
      return parsePlumeCaseFile(copy);
    };

    // Non-ISO timestamps would turn into NaN and bypass < / > range checks if accepted.
    expect(
      mutate((nat) => {
        for (const loc of nat.raw) ((loc as Record<string, unknown>).hourly as Record<string, unknown>).time = ['not-a-date', '2026-11-25T01:00'];
      }),
    ).toBeNull();

    // Non-ascending or duplicate axes are rejected.
    expect(mutate((nat) => (nat.lats = [41, 40]))).toBeNull();
    expect(mutate((nat) => (nat.lons = [-91, -91]))).toBeNull();

    // Different points must share the same hourly time-step count.
    expect(
      mutate((nat) => {
        const second = JSON.parse(JSON.stringify(nat.raw[1])) as { hourly: Record<string, unknown[]> };
        second.hourly.time = ['2026-11-25T00:00'];
        second.hourly.wind_speed_10m = [5];
        second.hourly.wind_direction_10m = [40];
        nat.raw[1] = second;
      }),
    ).toBeNull();

    // Prototype-polluting hourly keys are dropped without tainting Object.prototype.
    const protoCase = JSON.parse(
      JSON.stringify(base).replace('"wind_speed_10m":[5,6]', '"wind_speed_10m":[5,6],"__proto__":[1,2],"constructor":[1,2]'),
    );
    const parsed = parsePlumeCaseFile(protoCase);
    expect(parsed).not.toBeNull();
    const cleanedHourly = (parsed!.archive.national.raw[0] as { hourly: Record<string, unknown> }).hourly;
    expect(Object.prototype.hasOwnProperty.call(cleanedHourly, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(cleanedHourly, 'constructor')).toBe(false);
  });
});
