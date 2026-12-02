export const cargoBerth: readonly [number, number, number] = [12, 3.3, 43];

// A raised flight circuit clears the working roofs. Landed craft, approach
// and vertical lift all use the pontoon's longitudinal docking axis.
const phases: readonly (readonly [number, readonly [number, number, number], number])[] = [
  [0, cargoBerth, -1.57],
  [9, cargoBerth, -1.57],
  [17, [12, 24, 43], -1.57],
  [27, [-7, 38, 58], -2.97],
  [43, [-55, 64, 9], -4.54],
  [58, [-54, 72, -57], -5.26],
  [72, [28, 76, -94], -6.21],
  [85, [62, 57, -27], -7.42],
  [94, [35, 34, 44], -8.21],
  [100, [12, 22, 43], -7.85],
  [106, cargoBerth, -1.57 - 2 * Math.PI],
];

const tangent = (i: number, axis: 0 | 1 | 2): number => {
  if (i === 0 || i === phases.length - 1) return 0;
  const [ta, a] = phases[i - 1]!;
  const [tb, b] = phases[i]!;
  const [tc, c] = phases[i + 1]!;
  const before = (b[axis] - a[axis]) / (tb - ta);
  const after = (c[axis] - b[axis]) / (tc - tb);
  return before * after > 0 ? (2 * before * after) / (before + after) : 0;
};

export function ferryPose(seconds: number): {
  readonly pos: [number, number, number];
  readonly quat: [number, number, number, number];
} {
  const time = (seconds + 23) % 106;
  let i = 1;
  while (time > phases[i]![0]) i++;
  const [begin, from, startYaw] = phases[i - 1]!;
  const [end, to, endYaw] = phases[i]!;
  const u = (time - begin) / (end - begin);
  const v = u * u * (3 - 2 * u);
  const pos: [number, number, number] = [0, 1, 2].map(
    (j) =>
      from[j as 0 | 1 | 2] +
      (to[j as 0 | 1 | 2] - from[j as 0 | 1 | 2]) * v +
      (end - begin) *
        (u * (1 - u) ** 2 * tangent(i - 1, j as 0 | 1 | 2) -
          u * u * (1 - u) * tangent(i, j as 0 | 1 | 2)),
  ) as [number, number, number];
  const yaw = startYaw + (endYaw - startYaw) * v;
  return { pos, quat: [0, Math.sin(yaw * 0.5), 0, Math.cos(yaw * 0.5)] };
}
