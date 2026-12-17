import { entryFloor, stairHeight } from './gallery-access.ts';
import { marketHeight } from './market-route.ts';

type Rect = readonly [number, number, number, number];

export const paths: readonly Rect[] = [
  [-20, -3, -32, 34],
  [-3, 33, -32, -25],
  [22, 33, -25, 32],
  [-3, 22, 25, 32],
];
export const gangway = { x0: 26.2, x1: 19.95, z: 7.52, y: 0.035, end: 3.12 } as const;
const cabin: Rect = [17.28, 20.08, 6.84, 8.23];
const aisle: Rect = [17.19, 18.36, -0.05, 12.37];
export const intakeLanding: Rect = [-14.51, -8.39, -34.61, -30.59];
export const basketBase: readonly [number, number, number] = [-8.15, 1.03, -32.42];
const surface: readonly Rect[] = [
  ...paths,
  intakeLanding,
  aisle,
  [gangway.x1 - 0.1, gangway.x0, gangway.z - 0.86, gangway.z + 0.86],
  cabin,
];

function pontoonHeight(x: number, z: number): number | undefined {
  if (z < 31.76 || z > 44.25 || x < 10.87 || x > 20.72) return undefined;
  if (x <= 13.13 && z <= 33.55) return 0.45 * Math.max(0, Math.min(1, (z - 31.87) / 1.65));
  return onPontoonDeck(x, z) ? 0.45 : undefined;
}

function onPontoonDeck(x: number, z: number): boolean {
  if (z >= 33.36 && z <= 34.75 && x >= 15.16 && x <= 16.82 && (z <= 34.54 || x >= 15.56))
    return true;
  const corner = Math.max(0, 1 - (z - 33.29) / 1.48);
  if (z >= 33.29 && Math.abs(x - 12) <= 4.48 - 0.8 * corner && (z <= 34.69 || x >= 15.6))
    return true;
  if (z >= 34.26 && x >= 16.12 && (x <= 18.08 || z < 36.55 || z > 43.05)) return true;
  return false;
}

export function deckHeight(x: number, z: number): number {
  const dock = pontoonHeight(x, z);
  if (dock !== undefined) return dock;
  const market = marketHeight(x, z);
  if (market !== undefined) return market;
  const elevated = stairHeight(x, z, 0.015);
  if (elevated !== undefined) return elevated;
  const inspection = entryFloor(x, z, 0.015);
  if (inspection !== undefined) return inspection;
  if (z >= gangway.z - 0.89 && z <= gangway.z + 0.89 && x <= gangway.x0 && x >= gangway.x1)
    return gangway.y + ((gangway.end - gangway.y) * (gangway.x0 - x)) / (gangway.x0 - gangway.x1);
  if (x >= aisle[0] && x <= aisle[1] && z >= aisle[2] && z <= aisle[3]) return gangway.end;
  if (x >= cabin[0] && x <= cabin[1] && z >= cabin[2] && z <= cabin[3]) return gangway.end;
  return 0;
}

const inside = (x: number, z: number): boolean =>
  pontoonHeight(x, z) !== undefined ||
  marketHeight(x, z) !== undefined ||
  stairHeight(x, z, 0.015) !== undefined ||
  entryFloor(x, z, 0.015) !== undefined ||
  surface.some(([a, b, c, d]) => x >= a && x <= b && z >= c && z <= d);

export function walkable(x: number, z: number): boolean {
  const r = 0.22;
  if (!inside(x - r, z - r) || !inside(x + r, z - r) || !inside(x - r, z + r) || !inside(x + r, z + r))
    return false;
  if (z < -31.43 && Math.abs(x + 11.85) < 0.72) return false;
  if (x < -13 && z > -11.5 && z < 9) return false;
  if (x < -17 && z > 16) return false;
  if (x > -15.38 && x < -11.47 && Math.abs(z - 26.9) < 1.02) return false;
  return Math.hypot(x + 10, z - 18) >= 1;
}
