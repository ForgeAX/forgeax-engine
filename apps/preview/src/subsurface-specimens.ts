import { studioGrid } from './studio-specimens';

type Point = [number, number, number];
type Part = { mesh: ReturnType<typeof studioGrid>; finish?: string };
const turn = 2 * Math.PI;

// Revolve a measured silhouette, tilting the piece towards the camera to reveal the rim.
function turned(
  section: readonly (readonly [number, number])[],
  detail?: (a: number, row: number, p: Point) => void,
) {
  return studioGrid((u, v) => {
    const a = turn * u;
    const t = v * (section.length - 1);
    const i = Math.min(Math.floor(t), section.length - 2);
    const start = section[i],
      end = section[i + 1];
    if (!start || !end) throw new RangeError('A turned specimen needs two profile points');
    const [r0, h0] = start,
      [r1, h1] = end;
    const r = r0 + (r1 - r0) * (t - i);
    const p: Point = [r * Math.cos(a), h0 + (h1 - h0) * (t - i), -r * Math.sin(a)];
    detail?.(a, t, p);
    return [p[0], 0.94 * p[1] - 0.341 * p[2], 0.341 * p[1] + 0.94 * p[2]];
  });
}

function candle(): Part[] {
  const wax = turned(
    [
      [0.01, -1.04],
      [0.59, -1.04],
      [0.61, -1],
      [0.61, 0.28],
      [0.613, 0.68],
      [0.637, 0.69],
      [0.643, 0.75],
      [0.64, 0.94],
      [0.61, 1.02],
      [0.53, 1.01],
      [0.43, 0.91],
      [0.28, 0.83],
      [0.01, 0.83],
    ],
    (a, t, p) => {
      const drip = (at: number, width: number) => Math.exp((Math.cos(a - at) - 1) / width);
      const variation = 0.052 * Math.sin(3 * a) + 0.029 * Math.cos(5 * a + 0.4);
      const melt = 0.54 * drip(4.3, 0.009) + 0.28 * drip(5.35, 0.018) + 0.36 * drip(3.48, 0.016);
      const lip = Math.max(0, 1 - Math.abs(t - 5) / 2);
      p[1] += variation * Math.min(1, Math.max(0, t - 3)) * Math.min(1, (12 - t) / 2) - melt * lip;
    },
  );
  return [
    { mesh: wax },
    {
      mesh: turned([
        [0.01, -1.23],
        [0.56, -1.23],
        [0.6, -1.18],
        [0.77, -1.15],
        [0.85, -1.07],
        [0.86, -1.0],
        [0.83, -0.99],
        [0.78, -1.045],
        [0.01, -1.05],
      ]),
      finish: 'brass',
    },
    {
      mesh: turned(
        [
          [0.027, 0.82],
          [0.03, 1.03],
          [0.024, 1.16],
          [0.005, 1.21],
        ],
        (_a, t, p) => {
          p[0] += t * t * 0.008;
        },
      ),
      finish: 'wick',
    },
  ];
}

function pendant(): Part[] {
  // A carved bi-disc. Revolving the closed meridian leaves a genuine central bore.
  const disc = studioGrid((u, v) => {
    const a = turn * u,
      b = turn * v;
    const r = 0.615 + 0.386 * Math.cos(b);
    const face = Math.sin(b);
    const groove = (radius: number, width: number) =>
      Math.exp(-((r - radius) ** 2) / (width * width));
    const carving =
      0.024 * (groove(0.85, 0.014) + groove(0.88, 0.014) + groove(0.34, 0.019)) +
      0.038 * groove(0.61 + 0.107 * Math.sin(9 * a), 0.029);
    const x = r * Math.cos(a),
      z = 0.25 * face - carving * face;
    return [0.97 * x + 0.243 * z, r * Math.sin(a) - 0.18, z * 0.97 - 0.243 * x];
  });
  // A doubled silk cord passes through the bore and meets a brass slider.
  const cord = studioGrid((u, v) => {
    const a = turn * u,
      b = turn * v;
    const x = 0.095 * Math.cos(a),
      y = 0.68 + 0.82 * Math.sin(a),
      z = 0.33 * Math.cos(a);
    const dx = -0.095 * Math.sin(a),
      dy = 0.82 * Math.cos(a),
      dz = -0.33 * Math.sin(a);
    const n = Math.hypot(dx, dy, dz),
      k = 0.029;
    return [
      x + k * (0.943 * Math.cos(b) - ((0.332 * dy) / n) * Math.sin(b)),
      y + k * ((0.332 * dx + 0.943 * dz) / n) * Math.sin(b),
      z + k * (-0.332 * Math.cos(b) - ((0.943 * dy) / n) * Math.sin(b)),
    ];
  });
  return [
    { mesh: disc },
    { mesh: cord, finish: 'silk' },
    {
      mesh: turned([
        [0.045, 1.14],
        [0.083, 1.15],
        [0.08, 1.28],
        [0.045, 1.29],
      ]),
      finish: 'brass',
    },
  ];
}

export function specimenParts(wax: boolean) {
  return wax ? candle() : pendant();
}
