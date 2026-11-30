import { describe, expect, it } from 'vitest';
import { CONUS_GRID, gfsCycleIndex, insideConusGrid, sameGfsCycle } from './openMeteo';

describe('sameGfsCycle', () => {
  const HOUR = 3_600_000;
  const at = (iso: string) => Date.parse(iso);

  it('keeps a cube fresh until the next GFS run is published', () => {
    // 06Z run lands at 11:00Z and stays current until the 12Z run lands at 17:00Z.
    const fetched = at('2026-11-25T11:30:00Z');
    expect(sameGfsCycle(fetched, at('2026-11-25T16:59:00Z'))).toBe(true);
    expect(sameGfsCycle(fetched, at('2026-11-25T17:00:00Z'))).toBe(false);
  });

  it('supersedes a fetch made just before a run boundary', () => {
    const fetched = at('2026-11-25T10:59:00Z'); // still the 00Z run
    expect(gfsCycleIndex(fetched)).toBe(gfsCycleIndex(at('2026-11-25T05:00:00Z')));
    expect(sameGfsCycle(fetched, at('2026-11-25T11:00:00Z'))).toBe(false);
  });

  it('never allows more than four cube fetches per day', () => {
    const start = at('2026-11-25T00:00:00Z');
    const idx = Array.from({ length: 24 }, (_, h) => gfsCycleIndex(start + h * HOUR));
    const transitions = idx.filter((v, i) => i > 0 && v !== idx[i - 1]).length;
    expect(transitions).toBe(4);
  });
});

describe('insideConusGrid', () => {
  it('accepts the Iowa source and the grid corners', () => {
    expect(insideConusGrid(40.93, -91.26)).toBe(true);
    expect(insideConusGrid(CONUS_GRID.south, CONUS_GRID.west)).toBe(true);
    expect(insideConusGrid(CONUS_GRID.north, CONUS_GRID.east)).toBe(true);
  });

  it('rejects points outside the national grid', () => {
    // Alaska, Hawaii, and just-off-grid neighbours have no national winds.
    expect(insideConusGrid(61.2, -149.9)).toBe(false);
    expect(insideConusGrid(21.3, -157.8)).toBe(false);
    expect(insideConusGrid(CONUS_GRID.north + 0.01, -91)).toBe(false);
    expect(insideConusGrid(40, CONUS_GRID.west - 0.01)).toBe(false);
  });
});
