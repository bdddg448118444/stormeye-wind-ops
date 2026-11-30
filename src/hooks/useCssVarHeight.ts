// Publishes an element's live height as a CSS custom property on <html>, so
// decks, map padding and MapLibre controls clear the HUD bars at any width
// (the bars wrap to 2-3 rows on narrow screens).
import { useLayoutEffect, useRef } from 'react';

export function useCssVarHeight<T extends HTMLElement>(cssVar: string, gapPx: number) {
  const ref = useRef<T>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const root = document.documentElement;
    const apply = () => root.style.setProperty(cssVar, `${Math.ceil(el.getBoundingClientRect().height) + gapPx}px`);
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(el);
    return () => {
      ro.disconnect();
      root.style.removeProperty(cssVar);
    };
  }, [cssVar, gapPx]);
  return ref;
}
