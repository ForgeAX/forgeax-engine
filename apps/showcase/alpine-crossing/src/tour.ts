export type Vec = [number, number, number];
export type TourConfig = { pose: { eye: Vec; to: Vec; fov: number }; time: number; train: number };

export const duration = 40;
export const cuts = [0, 8, 15, 22, 31, duration];
export const checkpointNodes = [0, 8, 15.6, 23, 35.8, duration] as const;
export const checkpoints = [
  { id: 'lake', t: 0 },
  { id: 'train', t: 8 },
  { id: 'arch', t: 15.6 },
  { id: 'pass', t: 23 },
  { id: 'town', t: 35.8 },
] as const;

export const chapter = (t: number) => Math.max(0, cuts.findIndex((v) => v > t) - 1);
export const checkpointChapter = (t: number) =>
  Math.max(0, checkpointNodes.findIndex((v) => v > t) - 1);

function between(a: Vec, b: Vec, u: number): Vec {
  return [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u];
}

export function tour(t: number): TourConfig {
  const time = Math.max(0, Math.min(t, duration - 0.001));
  const i = chapter(time);
  const start = cuts[i],
    end = cuts[i + 1];
  if (start === undefined || end === undefined) throw Error('Invalid shot');
  const u = (time - start) / (end - start);
  const train = -28 - time * 2.51;
  const shot = (
    fromEye: Vec,
    toEye: Vec,
    fromTarget: Vec,
    toTarget: Vec,
    fov: number,
  ): TourConfig => ({
    pose: { eye: between(fromEye, toEye, u), to: between(fromTarget, toTarget, u), fov },
    time,
    train,
  });
  switch (i) {
    case 0:
      return shot([-111, 48, 146], [-77, 43, 117], [3, 62, -28], [-7, 55, -31], 44);
    case 1:
      return shot([-69, 54, 15], [-96, 51.5, 20], [-40, 47.4, 1], [-51, 46, -9], 47);
    case 2:
      return shot([1, 29, 28], [8.7, 31.4, 13.3], [6, 38, 0], [10.9, 35, 3.5], 49);
    case 3: {
      // Smooth approach from open lake into Market Avenue plaza so BOTH hero two-color houses
      // (roofs + walls, default vs swapped gold/stone) are clearly visible simultaneously at t=30.8s,
      // framed by canopy groves, town street, and distant alpine mountain horizon.
      const f = shot([1, 10, 110], [83, 23, -157], [0, 36, -46], [80, 14, -180], 54);
      f.pose.to = [
        1 + 79 * u ** 2,
        36 - 22 * u ** 1.5 + 3.5 * Math.sin(u * Math.PI),
        -46 - 134 * u ** 1.6,
      ];
      return f;
    }
    default:
      return shot([83, 23, -157], [25, 78, -87], [80, 14, -180], [70, 16, -182], 52);
  }
}
