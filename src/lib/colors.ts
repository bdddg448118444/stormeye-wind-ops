// Wind-speed colour ramp (mph) shared by particles, wash and legend.
export const SPEED_STOPS: [number, [number, number, number]][] = [
  [0, [38, 64, 128]],
  [5, [0, 140, 220]],
  [12, [0, 240, 255]],
  [22, [16, 185, 129]],
  [32, [163, 230, 53]],
  [45, [245, 158, 11]],
  [60, [249, 115, 22]],
  [80, [239, 68, 68]],
  [110, [217, 70, 239]],
  [150, [167, 139, 250]],
  [200, [255, 255, 255]],
];

export const SPEED_MAX = 200;

export function speedRGB(mph: number): [number, number, number] {
  const s = Math.max(0, Math.min(SPEED_MAX, mph || 0));
  for (let k = 1; k < SPEED_STOPS.length; k++) {
    const [s1, c1] = SPEED_STOPS[k];
    if (s <= s1) {
      const [s0, c0] = SPEED_STOPS[k - 1];
      const w = (s - s0) / (s1 - s0);
      return [
        Math.round(c0[0] + (c1[0] - c0[0]) * w),
        Math.round(c0[1] + (c1[1] - c0[1]) * w),
        Math.round(c0[2] + (c1[2] - c0[2]) * w),
      ];
    }
  }
  return SPEED_STOPS[SPEED_STOPS.length - 1][1];
}

/** CSS gradient (left = calm) for the legend. */
export function speedGradientCss(): string {
  const parts = SPEED_STOPS.map(([s, [r, g, b]]) => `rgb(${r},${g},${b}) ${((s / SPEED_MAX) * 100).toFixed(1)}%`);
  return `linear-gradient(90deg, ${parts.join(', ')})`;
}
