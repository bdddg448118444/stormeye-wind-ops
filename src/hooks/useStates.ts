import { useEffect, useState } from 'react';
import { fetchStates } from '../api/states';
import type { StatesCollection } from '../lib/plume';

export function useStates(): StatesCollection | null {
  const [states, setStates] = useState<StatesCollection | null>(null);
  useEffect(() => {
    const ctl = new AbortController();
    fetchStates(ctl.signal)
      .then((g) => {
        if (!ctl.signal.aborted) setStates(g);
      })
      .catch((e: Error) => {
        if (!ctl.signal.aborted) console.info(`[StormEye] state boundaries unavailable: ${e.message}`);
      });
    return () => ctl.abort();
  }, []);
  return states;
}
