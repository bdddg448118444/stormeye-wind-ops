import { describe, expect, it } from 'vitest';
import { BlendedSampler } from './grid';
import { buildForecastCells } from './forecast';
import { HOUR, makeGrid } from '../test/fixtures';

const T0 = Date.UTC(2026, 10, 22, 18);
const lats = [28, 33, 38];
const lons = [-104, -99, -94];
const times = [T0, T0 + HOUR];

function cells(precip: (lat: number, lon: number, t: number) => number, cape = 0) {
  const grid = makeGrid(lats, lons, times, { precip, cape: () => cape });
  return buildForecastCells(new BlendedSampler(grid), T0);
}

describe('buildForecastCells', () => {
  it('turns GFS precipitation into rain cells', () => {
    const fc = cells((lat, lon) => (lat === 33 && lon === -99 ? 5 : 0));
    expect(fc.features.length).toBeGreaterThan(0);
    expect(fc.features.every((f) => f.properties?.kind === 'rain')).toBe(true);
    expect(fc.features.some((f) => Number(f.properties?.intensity) > 0.5)).toBe(true);
    expect(fc.features.every((f) => f.geometry.type === 'Point')).toBe(true);
  });

  it('uses high CAPE without rain as cloud cells', () => {
    const fc = cells(() => 0, 3200);
    expect(fc.features.length).toBeGreaterThan(0);
    expect(fc.features.every((f) => f.properties?.kind === 'cloud')).toBe(true);
  });

  it('returns an empty collection for a dry, stable field', () => {
    expect(cells(() => 0, 200).features).toHaveLength(0);
  });

  it('keeps the strongest cells when capping the collection', () => {
    const fc = cells((lat, lon) => (lat === 33 && lon === -99 ? 8 : 0.2));
    expect(fc.features.length).toBeLessThanOrEqual(900);
    const last = fc.features[fc.features.length - 1];
    expect(Number(last.properties?.intensity)).toBeGreaterThan(0.5);
  });
});
