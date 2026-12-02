const cosine = 0.62;
const sine = Math.sqrt(1 - cosine * cosine);

export const housingPose = [-49, 4, -103, 0.65, 0.87] as const;
export const condenserPoint = (u: number, y: number, d: number): [number, number, number] => [
  cosine * u - sine * d,
  y,
  -sine * u - cosine * d,
];

export interface CondenserLamp {
  readonly seat: readonly [number, number, number];
  readonly bracket: readonly [number, number, number];
  readonly aim: readonly [number, number, number];
  readonly color: readonly [number, number, number];
  readonly power: number;
}

export const condenserLamps: readonly CondenserLamp[] = [
  {
    seat: [-3.82, 17.96, 3.68],
    bracket: [-3.82, 17.52, 3.3],
    aim: [-0.75, 20.94, 0.86],
    color: [0.61, 0.83, 0.94],
    power: 43,
  },
  {
    seat: [-4.08, 24.55, 3.51],
    bracket: [-4.61, 24.3, 0.79],
    aim: [-0.55, 22.22, 1.12],
    color: [1, 0.78, 0.54],
    power: 87,
  },
  {
    seat: [2.97, 25.48, 3.1],
    bracket: [2.91, 26.22, -0.09],
    aim: [0.02, 21.6, 0.94],
    color: [0.74, 0.88, 0.96],
    power: 51,
  },
];

export function condenserWorld(seat: readonly [number, number, number]): [number, number, number] {
  const [x, y, z] = condenserPoint(seat[0], seat[1], seat[2]);
  const [tx, ty, tz, a, scale] = housingPose;
  return [
    tx + scale * (Math.cos(a) * x + Math.sin(a) * z),
    ty + scale * y,
    tz + scale * (-Math.sin(a) * x + Math.cos(a) * z),
  ];
}

export const fanPosition = condenserWorld([-0.13, 21.52, 0]);
export const fanYaw = housingPose[3] + Math.atan2(-sine, -cosine);
export const fanScale = housingPose[4];
