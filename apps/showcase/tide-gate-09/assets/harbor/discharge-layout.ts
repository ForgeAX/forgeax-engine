// Face widths and orientations follow the three weirs around each filtration tower.
export const dischargeSlots: readonly (readonly [number, number])[] = [
  [0.66, 2.18],
  [0.86, 1.03],
  [2.16, 0.65],
];
export const filtrationSites: readonly (readonly [number, number])[] = [
  [-17, -42],
  [39, 38],
];

export function outletPoint(
  x: number,
  z: number,
  angle: number,
  across: number,
  run: number,
  y: number,
): [number, number, number] {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return [x + (13.39 + run) * c - across * s, y, z + (8.24 + run) * s + across * c];
}

export const landingRun = 1.32;

export function dischargeFootprints(): [number, number, number, number][] {
  return filtrationSites.flatMap(([x, z]) =>
    dischargeSlots.map(([a, width]): [number, number, number, number] => {
      const [xx, , zz] = outletPoint(x, z, a, 0, landingRun, -0.38);
      return [xx, zz, Math.cos(a) * width, Math.sin(a) * width];
    }),
  );
}

export const basinLevel = (x: number, z: number): number =>
  -0.38 + 0.035 * Math.sin(x * 1.3 + z * 1.8) + 0.031 * Math.sin(0.8 * x - 2.92 * z);
