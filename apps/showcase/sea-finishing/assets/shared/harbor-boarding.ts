import { GameConfig } from './game-config.ts';

/** 系泊船、登船交互及任务共用当前港口的布局配表。 */
export function dockedBoatBoarding() {
  const { island, pier, docked_boat: boat } = GameConfig.harborLayout;
  const pierEdgeX = island.center[0]! + pier.main_width_m / 2;
  const pivot: [number, number, number] = [
    pierEdgeX + GameConfig.harborLife.boat_berth_clearance_m + boat.offset_side_m,
    0,
    pier.root_z - boat.offset_along_m,
  ];
  const position: [number, number, number] = [
    pierEdgeX - boat.boarding_inset_m,
    pier.deck_y,
    pivot[2],
  ];
  // The guide marker sits inside the pier. Extend the usable strip from the
  // marker to the edge and along the side of the moored boat.
  const area = [
    position[0], pierEdgeX, pivot[2] - boat.boarding_half_span_m, pivot[2] + boat.boarding_half_span_m,
  ] as const;
  return { pivot, position, area, radiusM: boat.boarding_radius_m };
}

export function boardingDistance(x: number, z: number, area: readonly [number, number, number, number]): number {
  const [minX, maxX, minZ, maxZ] = area;
  return Math.hypot(Math.max(0, minX - x, x - maxX), Math.max(0, minZ - z, z - maxZ));
}

export function inBoatBoardingRange(x: number, z: number, boarding = dockedBoatBoarding()): boolean {
  return boardingDistance(x, z, boarding.area) <= boarding.radiusM;
}
