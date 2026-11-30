// Local US state boundaries. Static asset, no API key, no CORS dependency.
import type { StatesCollection } from '../lib/plume';

export async function fetchStates(signal?: AbortSignal): Promise<StatesCollection> {
  const res = await fetch(`${import.meta.env.BASE_URL}us-states.geojson`, { signal });
  if (!res.ok) throw new Error(`states HTTP ${res.status}`);
  const json = (await res.json()) as StatesCollection;
  if (json?.type !== 'FeatureCollection') throw new Error('states: not a FeatureCollection');
  return json;
}
