export const recoverySite = [-44, 6, -83, 0.73, 1.18] as const;

export function recoveryWorld([x, y, z]: readonly [number, number, number]): [number, number, number] {
  const [tx, ty, tz, a, s] = recoverySite;
  return [
    tx + s * (x * Math.cos(a) + z * Math.sin(a)),
    ty + s * y,
    tz + s * (z * Math.cos(a) - x * Math.sin(a)),
  ];
}

export function recoveryLocal(p: readonly [number, number, number]): [number, number, number] {
  const [tx, ty, tz, a, s] = recoverySite;
  const x = (p[0] - tx) / s;
  const z = (p[2] - tz) / s;
  return [x * Math.cos(a) - z * Math.sin(a), (p[1] - ty) / s, z * Math.cos(a) + x * Math.sin(a)];
}
