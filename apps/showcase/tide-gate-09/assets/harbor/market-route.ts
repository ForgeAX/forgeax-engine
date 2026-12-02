import { recoveryWorld } from './recovery-site.ts';

export type Point3 = readonly [number, number, number];
export type LanternSite = readonly [string, Point3, number, number, number];
export type PlayerView5 = readonly [number, number, number, number, number];

export const lanternSites: readonly LanternSite[] = [
  ['quarantine-gardens', [-81, 6, -109], 0.53, 1.02, 0],
  ['tide-observatory', [-20, 4, -143], 0.22, 1.12, 1],
  ['pilot-quarters', [46, 9, -134], -0.25, 1.03, 2],
  ['east-packet-market', [102, 5, -88], -0.66, 0.91, 1],
];

export function streetPoint(style: number, terrace: number, bay: number): [number, number, number] {
  const bays = terrace === 3 ? 5 : 6;
  return [
    (bay - (bays - 1) / 2) * 9.18 + (terrace % 2 ? 2.65 : -1.3) - 4.43,
    9.3 + terrace * 8.25 + 2.85 * Math.sin(bay * 0.78 + style) + 0.67 * bay,
    11.55 - terrace * 5.33 + 2.8 * Math.cos(bay * 0.81 + style * 0.67),
  ];
}

// The quay-side clamp holds the inspection light outside the walking surface.
export function serviceLampAim(
  at: (u: number, h: number, d: number) => [number, number, number],
): { readonly face: [number, number, number]; readonly target: [number, number, number] } {
  return { face: at(0.241, 2.48, -2.2), target: at(0.407, 2.23, -2.79) };
}

export function collectorRailLamp(): {
  readonly seat: [number, number, number];
  readonly lens: [number, number, number];
  readonly target: [number, number, number];
} {
  const a = streetPoint(0, 0, 1);
  const b = streetPoint(0, 0, 2);
  const at = (u: number, h: number, d: number): [number, number, number] => [
    a[0] + u * (b[0] - a[0]),
    a[1] + u * (b[1] - a[1]) + h,
    a[2] + u * (b[2] - a[2]) + d,
  ];
  return {
    seat: at(0.918, 0.92, 1.6),
    lens: at(0.918, 1.67, 2.4),
    target: at(1.5193, 2.847, -0.518),
  };
}

export function districtPoint(
  site: LanternSite,
  [x, y, z]: readonly number[],
): [number, number, number] {
  const [, pos, angle, scale] = site;
  const cs = Math.cos(angle);
  const sn = Math.sin(angle);
  return [
    pos[0] + scale * (x! * cs + z! * sn),
    pos[1] + scale * y!,
    pos[2] + scale * (-x! * sn + z! * cs),
  ];
}

export const marketWorld = (p: readonly number[]): [number, number, number] =>
  districtPoint(lanternSites[0]!, p);
const market = Array.from({ length: 6 }, (_, i) => marketWorld(streetPoint(0, 0, i)));

export const bridgePath: readonly Point3[] = [
  [-24.35, 4.48, -33.62],
  [-33, 6.8, -35.55],
  [-42, 9.9, -38],
  [-51, 13.5, -41],
  [-68, 20.2, -39],
  [-83, 24.1, -51],
  [-82, 24.4, -66],
  [-86.7, 21.6, -75.8],
  [-97.7, 19.2, -77.4],
  [-104.5, 17.0, -71.0],
  [-106.6, 16.5, -73.8],
  [-103.5, 15.8, -78.2],
  market[0]!,
];

const finalPoint: [number, number, number] = [
  market[4]![0] + 0.87 * (market[5]![0] - market[4]![0]),
  market[4]![1] + 0.87 * (market[5]![1] - market[4]![1]),
  market[4]![2] + 0.87 * (market[5]![2] - market[4]![2]),
];
export const marketWalk: readonly Point3[] = [...bridgePath, ...market.slice(1, -1), finalPoint];
export const marketDetour: readonly (readonly [number, number])[] = marketWalk
  .concat(marketWalk.slice(0, -1).reverse())
  .map(([x, , z]) => [x, z]);

const streetNormal = [Math.sin(lanternSites[0]![2]), Math.cos(lanternSites[0]![2])] as const;
export const bridgeEdges: readonly (readonly [Point3, Point3])[] = bridgePath.map(([x, y, z], i) => {
  const a = bridgePath[Math.max(i - 1, 0)]!;
  const b = bridgePath[Math.min(i + 1, bridgePath.length - 1)]!;
  const dx = b[0] - a[0];
  const dz = b[2] - a[2];
  const d = Math.hypot(dx, dz);
  const end = i === bridgePath.length - 1;
  const w = i === 0 ? 0.7 : i === 1 ? 0.96 : 1.38;
  const nx = end ? streetNormal[0] : -dz / d;
  const nz = end ? streetNormal[1] : dx / d;
  // Preserve the edge order where the bridge becomes the terrace's street.
  return [
    [x - w * nx, y, z - w * nz],
    [x + w * nx, y, z + w * nz],
  ];
});

const streets: readonly (readonly [Point3, Point3])[] = market.map((p) => [
  [p[0] - 1.6 * 1.02 * streetNormal[0], p[1], p[2] - 1.6 * 1.02 * streetNormal[1]],
  [p[0] + 1.6 * 1.02 * streetNormal[0], p[1], p[2] + 1.6 * 1.02 * streetNormal[1]],
]);

// The opening in the existing parapet and the deck share their two edge points.
export const galleryOpening = [0.44, 0.72] as const;
const galleryJoin = galleryOpening.map((u): [number, number, number] => [
  streets[3]![1][0] + u * (streets[4]![1][0] - streets[3]![1][0]),
  streets[3]![1][1] + u * (streets[4]![1][1] - streets[3]![1][1]),
  streets[3]![1][2] + u * (streets[4]![1][2] - streets[3]![1][2]),
]) as unknown as readonly [Point3, Point3];
const galleryCross = (left: number, right: number, y: number, z: number): readonly [Point3, Point3] => [
  recoveryWorld([left, y, z]),
  recoveryWorld([right, y, z]),
];
export const galleryDeck: readonly (readonly [Point3, Point3])[] = [
  galleryJoin,
  galleryCross(-8.28, -6.2, 11.15, -24.35),
  galleryCross(-8.82, -6.75, 11.8, -18.57),
  galleryCross(-8.17, -5.88, 12.34, -15.3),
  galleryCross(-7.65, -4.63, 12.42, -13.01),
  galleryCross(-7.65, -4.63, 12.42, -11.74),
];

// Cleated gangway from the seaward platform through the west service door.
export const servicePassage: readonly (readonly [Point3, Point3])[] = [
  galleryCross(-7.52, -6.05, 12.42, -11.74),
  galleryCross(-7.52, -6.05, 11.22, -8.43),
  galleryCross(-7.52, -6.05, 11.22, -7.09),
];
export const galleryWaypoints: readonly [number, number, number][] = galleryDeck.map(([a, b]) => [
  (a[0] + b[0]) * 0.5,
  (a[1] + b[1]) * 0.5,
  (a[2] + b[2]) * 0.5,
]);

const nearPump = recoveryWorld([-5.08, 12.42, -12.14]);
export const pumpOperatorView: PlayerView5 = [
  nearPump[0],
  nearPump[2],
  ...recoveryWorld([-0.73, 12.93, -6.3]),
];
const wheelLanding = recoveryWorld([-6.78, 11.22, -7.4]);
export const headerWheelView: PlayerView5 = [
  wheelLanding[0],
  wheelLanding[2],
  ...recoveryWorld([-5.26, 12.59, -6.71]),
];
const passageEye = recoveryWorld([-6.94, 11.22, -8.17]);
export const pumpRoomView: PlayerView5 = [
  passageEye[0],
  passageEye[2],
  ...recoveryWorld([-2.18, 13.58, -4.88]),
];

interface FloorTriangle {
  readonly a: Point3;
  readonly ux: number;
  readonly uz: number;
  readonly vx: number;
  readonly vz: number;
  readonly inv: number;
  readonly uy: number;
  readonly vy: number;
  readonly x0: number;
  readonly x1: number;
  readonly z0: number;
  readonly z1: number;
}

const edges: readonly (readonly [Point3, Point3])[] = [...bridgeEdges, ...streets.slice(1)];
const triangles: FloorTriangle[] = [];
function floorTriangle(a: Point3, b: Point3, c: Point3): void {
  const ux = b[0] - a[0];
  const uz = b[2] - a[2];
  const vx = c[0] - a[0];
  const vz = c[2] - a[2];
  const det = ux * vz - uz * vx;
  if (Math.abs(det) > 0.001) {
    triangles.push({
      a,
      ux,
      uz,
      vx,
      vz,
      inv: 1 / det,
      uy: b[1] - a[1],
      vy: c[1] - a[1],
      x0: Math.min(a[0], b[0], c[0]) - 0.015,
      x1: Math.max(a[0], b[0], c[0]) + 0.015,
      z0: Math.min(a[2], b[2], c[2]) - 0.015,
      z1: Math.max(a[2], b[2], c[2]) + 0.015,
    });
  }
}

for (let i = 1; i < edges.length; i++) {
  const [a, b] = edges[i - 1]!;
  const [c, d] = edges[i]!;
  floorTriangle(a, b, c);
  floorTriangle(b, c, d);
}
for (const surface of [galleryDeck, servicePassage]) {
  for (let i = 1; i < surface.length; i++) {
    const [a, b] = surface[i - 1]!;
    const [c, d] = surface[i]!;
    floorTriangle(a, b, c);
    floorTriangle(b, c, d);
  }
}

// The operator can pass the left end of the sampling counter and stand on
// the modeled floor between the bench and cultivation cabinet.
const bayStart = streetPoint(0, 0, 2);
const bayEnd = streetPoint(0, 0, 3);
function cultureFloor(u: number, d: number): [number, number, number] {
  return marketWorld([
    bayStart[0] + u * (bayEnd[0] - bayStart[0]),
    bayStart[1] + u * (bayEnd[1] - bayStart[1]) - 0.005,
    bayStart[2] + u * (bayEnd[2] - bayStart[2]) + d,
  ]);
}
const culturePads: readonly (readonly [number, number, number, number])[] = [
  [0.081, 0.19, -4.93, -1.5],
  [0.081, 0.79, -5.0, -3.72],
];
for (const [u0, u1, d0, d1] of culturePads) {
  const a = cultureFloor(u0, d0);
  const b = cultureFloor(u1, d0);
  const c = cultureFloor(u0, d1);
  const d = cultureFloor(u1, d1);
  floorTriangle(a, b, c);
  floorTriangle(b, c, d);
}
export const cultureServiceWalk: readonly Point3[] = (
  [
    [0.136, -0.65],
    [0.136, -4.37],
    [0.39, -4.37],
  ] as const
).map(([u, d]) => cultureFloor(u, d));

export function marketHeight(x: number, z: number): number | undefined {
  if (x > -23.8 || z > -32.5) return undefined;
  for (const t of triangles) {
    if (x < t.x0 || x > t.x1 || z < t.z0 || z > t.z1) continue;
    const dx = x - t.a[0];
    const dz = z - t.a[2];
    const u = (dx * t.vz - dz * t.vx) * t.inv;
    const v = (t.ux * dz - t.uz * dx) * t.inv;
    if (u >= -0.001 && v >= -0.001 && u + v <= 1.001) return t.a[1] + u * t.uy + v * t.vy;
  }
  return undefined;
}

const bay2 = streetPoint(0, 0, 2);
const bay3 = streetPoint(0, 0, 3);
const center: [number, number, number] = [
  (bay2[0] + bay3[0]) * 0.5,
  (bay2[1] + bay3[1]) * 0.5,
  (bay2[2] + bay3[2]) * 0.5,
];
const eye = marketWorld([center[0], center[1], center[2] + 0.32]);
const subject = marketWorld([center[0] + 0.35, center[1] + 1.43, center[2] - 3.14]);
export const cultureView: PlayerView5 = [eye[0], eye[2], ...subject];

const westApproach = streetPoint(0, 0, 1);
const turn = marketWorld([westApproach[0] + 2.18, westApproach[1], westApproach[2] + 0.54]);
const rim = marketWorld([center[0] + 0.15, center[1] + 3.74, center[2] - 0.49]);
export const catchmentApproach: PlayerView5 = [turn[0], turn[2], ...rim];
const under = marketWorld([center[0] + 2.17, center[1], center[2] + 0.22]);
const hopper = marketWorld([center[0] - 0.8, center[1] + 2.92, center[2] - 2.47]);
export const catchmentDetail: PlayerView5 = [under[0], under[2], ...hopper];

// At the end of the neighboring stall the collector fits within the frame
// from the walking surface, including its rolled lip and receiving screen.
const collectorAxis = Math.atan2(bay2[2] - bay3[2], bay3[0] - bay2[0]);
const collectorPoint = ([x, y, z]: Point3): [number, number, number] =>
  marketWorld([
    center[0] + Math.cos(collectorAxis) * x + Math.sin(collectorAxis) * z,
    center[1] + y,
    center[2] - Math.sin(collectorAxis) * x + Math.cos(collectorAxis) * z,
  ]);
const frontEye = collectorPoint([-7, 0, 1.25]);
export const collectorPortrait: PlayerView5 = [
  frontEye[0],
  frontEye[2],
  ...collectorPoint([-0.7, 2.5, -1.7]),
];

const serviceEye = collectorPoint([-2.45, 0, -0.2]);
export const strainerCloseup: PlayerView5 = [
  serviceEye[0],
  serviceEye[2],
  ...collectorPoint([-0.92, 1.94, -2.37]),
];

const lampEye = collectorPoint([-4.8, 0, 0.38]);
const lampSubject = marketWorld([center[0] - 2.78, center[1] + 2.57, center[2] - 1.7]);
export const lampInspection: PlayerView5 = [lampEye[0], lampEye[2], ...lampSubject];

const caseEye = collectorPoint([-4.5, 0, -0.93]);
const caseBay = streetPoint(0, 0, 2);
const caseNext = streetPoint(0, 0, 3);
const lerpBay = (u: number, dy: number, dz: number): [number, number, number] =>
  marketWorld([
    caseBay[0] + u * (caseNext[0] - caseBay[0]),
    caseBay[1] + u * (caseNext[1] - caseBay[1]) + dy,
    caseBay[2] + u * (caseNext[2] - caseBay[2]) + dz,
  ]);
const caseSubject = lerpBay(0.265, 1.77, -5.67);
export const propagationWindow: PlayerView5 = [caseEye[0], caseEye[2], ...caseSubject];

const nurseryEye = lerpBay(0.28, 0, -0.81);
export const nurseryBench: PlayerView5 = [nurseryEye[0], nurseryEye[2], ...caseSubject];

const operator = cultureServiceWalk.at(-1)!;
const cropTarget = lerpBay(0.265, 1.8, -5.76);
export const growTrayInspection: PlayerView5 = [operator[0], operator[2], ...cropTarget];

const bedEye = cultureFloor(0.263, -4.1);
const fullTrayTarget = lerpBay(0.267, 1.86, -5.86);
export const nurseryBedView: PlayerView5 = [bedEye[0], bedEye[2], ...fullTrayTarget];

const plugEye = cultureFloor(0.117, -4.63);
const plugTarget = lerpBay(0.166, 1.5, -5.81);
export const plugInspection: PlayerView5 = [plugEye[0], plugEye[2], ...plugTarget];

const pilotSite = lanternSites.find(([name]) => name === 'pilot-quarters')!;
const pilotRow = streetPoint(pilotSite[4], 3, pilotSite[4] + 1);
export const pilotRoof = districtPoint(pilotSite, [
  pilotRow[0] + 4.43,
  pilotRow[1] + 8.8,
  pilotRow[2] - 3.95,
]);
export const pilotAngle = pilotSite[2];

const endRoad = streetPoint(0, 0, 5);
export const headworksPoint = (x: number, y: number, z: number): [number, number, number] =>
  marketWorld([endRoad[0] + 9.43 + x, endRoad[1] - 1.3 + y, endRoad[2] + 2.39 + z]);
const approach: [number, number, number] = [
  market[4]![0] + 0.06 * (market[5]![0] - market[4]![0]),
  market[4]![1] + 0.06 * (market[5]![1] - market[4]![1]),
  market[4]![2] + 0.06 * (market[5]![2] - market[4]![2]),
];
export const headworksView: PlayerView5 = [
  approach[0],
  approach[2],
  ...headworksPoint(-0.45, 7.3, -0.5),
];

const chartRoad = streetPoint(0, 0, 4);
export const chartWorld = ([u, h, d]: Point3): [number, number, number] =>
  marketWorld([chartRoad[0] + 4.43 + u, chartRoad[1] - 1.3 + h, chartRoad[2] - 5.81 + d]);
const chartEye = marketWorld([
  chartRoad[0] + 0.58 * (endRoad[0] - chartRoad[0]),
  chartRoad[1] + 0.58 * (endRoad[1] - chartRoad[1]),
  chartRoad[2] + 0.58 * (endRoad[2] - chartRoad[2]) + 0.55,
]);
export const chartView: PlayerView5 = [chartEye[0], chartEye[2], ...chartWorld([-0.05, 2.69, 0.81])];

// Sightline from the quay landing where both buildings meet.
export const recoveryHallView: PlayerView5 = [-66.56648, -107.66975, -48.32, 23.24, -87.81];
