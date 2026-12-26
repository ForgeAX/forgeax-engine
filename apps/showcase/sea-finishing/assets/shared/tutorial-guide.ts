import type { GuideSync } from './fishing-channel.ts';
import { GameConfig } from './game-config.ts';
import { inRect, walkable } from './harbor-navigation.ts';
import { boardingDistance } from './harbor-boarding.ts';

/** 地面光圈、屏幕标记与任务到达判定使用同一个实时导航结果。 */
export function tutorialNavigation(guide: GuideSync, x: number, z: number, lineVisible: boolean, offshore: boolean) {
  const approaching = Boolean(guide.approachPos && guide.targetArea && !inRect(x, z, guide.targetArea));
  const targetPos = approaching ? guide.approachPos! : guide.targetPos;
  const radiusM = approaching ? guide.approachRadiusM ?? 0 : guide.arriveRadiusM;
  const distanceM = guide.boardingArea
    ? boardingDistance(x, z, guide.boardingArea)
    : Math.hypot(x - targetPos[0], z - targetPos[2]);
  const inRange = radiusM > 0 && distanceM <= radiusM;
  const atApproach = guide.active && !offshore && approaching && inRange;
  const arrived = guide.active && !offshore && !approaching && guide.guideMode !== 'cast' && inRange;
  const navigationVisible = guide.active && !offshore && !arrived && !atApproach
    && !(guide.guideMode === 'cast' && lineVisible);
  return { targetPos, radiusM, distanceM, atApproach, arrived, navigationVisible, returnToHarbor: offshore };
}

export type GroundPoint = readonly [number, number];
const config = GameConfig.tutorialNavigation;
const distance = (a: GroundPoint, b: GroundPoint) => Math.hypot(b[0] - a[0], b[1] - a[1]);

export function guideWalkSegmentClear(a: GroundPoint, b: GroundPoint): boolean {
  const count = Math.max(1, Math.ceil(distance(a, b) / config.route_probe_m));
  for (let i = 1; i <= count; i++) {
    const t = i / count;
    if (!walkable(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)) return false;
  }
  return true;
}

/** Short local A* route through the same walkable areas and door blockers as the player. */
export function planTutorialRoute(start: GroundPoint, target: GroundPoint, radiusM: number): GroundPoint[] {
  if (guideWalkSegmentClear(start, target)) return [start, target];
  const grid = config.route_grid_m;
  const margin = config.route_margin_m;
  const minX = Math.min(start[0], target[0]) - margin, maxX = Math.max(start[0], target[0]) + margin;
  const minZ = Math.min(start[1], target[1]) - margin, maxZ = Math.max(start[1], target[1]) + margin;
  type Node = { ix: number; iz: number; cost: number; estimate: number; parent: Node | null };
  const point = (node: Node): GroundPoint => [start[0] + node.ix * grid, start[1] + node.iz * grid];
  const first: Node = { ix: 0, iz: 0, cost: 0, estimate: distance(start, target), parent: null };
  const open: Node[] = [first];
  const best = new Map<string, number>([['0,0', 0]]);
  let visited = 0;
  let end: Node | null = null;
  let reachesCenter = false;
  while (open.length && visited < config.route_max_nodes) {
    let nearest = 0;
    for (let i = 1; i < open.length; i++) if (open[i]!.estimate < open[nearest]!.estimate) nearest = i;
    const node = open.splice(nearest, 1)[0]!;
    if (node.cost !== best.get(`${node.ix},${node.iz}`)) continue;
    visited++;
    const a = point(node);
    if (distance(a, target) <= Math.max(radiusM * 0.8, grid * 0.65)) {
      end = node;
      reachesCenter = guideWalkSegmentClear(a, target);
      break;
    }
    if (distance(a, target) <= margin && guideWalkSegmentClear(a, target)) {
      end = node;
      reachesCenter = true;
      break;
    }
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
      if (!dx && !dz) continue;
      const ix = node.ix + dx, iz = node.iz + dz;
      const x = start[0] + ix * grid, z = start[1] + iz * grid;
      if (x < minX || x > maxX || z < minZ || z > maxZ) continue;
      const key = `${ix},${iz}`;
      const cost = node.cost + grid * Math.hypot(dx, dz);
      if (cost >= (best.get(key) ?? Infinity) || !guideWalkSegmentClear(a, [x, z])) continue;
      best.set(key, cost);
      open.push({ ix, iz, cost, estimate: cost + distance([x, z], target), parent: node });
    }
  }
  if (!end) return [];
  const path: GroundPoint[] = [];
  for (let node: Node | null = end; node; node = node.parent) path.push(point(node));
  path.reverse();
  if (reachesCenter) path.push(target);
  // Remove needless grid corners so the road arrows follow a clean walkable line.
  const smooth: GroundPoint[] = [path[0]!];
  for (let i = 0; i < path.length - 1;) {
    let next = path.length - 1;
    while (next > i + 1 && !guideWalkSegmentClear(path[i]!, path[next]!)) next--;
    smooth.push(path[next]!);
    i = next;
  }
  return smooth;
}

/** Project movement onto the original path so its markers stay anchored to the ground. */
export function projectTutorialRoute(path: readonly GroundPoint[], player: GroundPoint) {
  let along = 0;
  let nearest: { point: GroundPoint; along: number; distance: number; segment: number } | undefined;
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1]!, b = path[i]!;
    const dx = b[0] - a[0], dz = b[1] - a[1];
    const length = Math.hypot(dx, dz);
    if (length <= 1e-6) continue;
    const t = Math.max(0, Math.min(1, ((player[0] - a[0]) * dx + (player[1] - a[1]) * dz) / (length * length)));
    const point: GroundPoint = [a[0] + dx * t, a[1] + dz * t];
    const deviation = distance(player, point);
    if (!nearest || deviation < nearest.distance) nearest = { point, along: along + t * length, distance: deviation, segment: i };
    along += length;
  }
  return nearest;
}

export function tutorialRouteNeedsReplan(path: readonly GroundPoint[], player: GroundPoint): boolean {
  const projection = projectTutorialRoute(path, player);
  if (!projection || projection.distance > config.route_move_refresh_m || !guideWalkSegmentClear(player, projection.point)) return true;
  if (!guideWalkSegmentClear(projection.point, path[projection.segment]!)) return true;
  return path.slice(projection.segment + 1).some((point, i) => !guideWalkSegmentClear(path[projection.segment + i]!, point));
}

export function tutorialRouteArrows(path: readonly GroundPoint[], player: GroundPoint = path[0] ?? [0, 0]) {
  const arrows: { x: number; z: number; yaw: number }[] = [];
  let offset = config.ground_arrow_offset_m;
  const length = path.slice(1).reduce((sum, point, i) => sum + distance(path[i]!, point), 0);
  const end = length - config.ground_arrow_end_clearance_m;
  const projection = projectTutorialRoute(path, player);
  if (!projection || end <= config.ground_arrow_min_distance_m) return arrows;
  if (end < offset) offset = Math.min(end, Math.max(config.ground_arrow_min_distance_m, length * 0.65));
  const ahead = projection.along + config.ground_arrow_min_distance_m;
  if (offset < ahead) offset += Math.ceil((ahead - offset) / config.ground_arrow_spacing_m) * config.ground_arrow_spacing_m;
  let traversed = 0;
  for (let i = 1; i < path.length && arrows.length < config.ground_arrow_count; i++) {
    const a = path[i - 1]!, b = path[i]!;
    const segment = distance(a, b);
    if (segment <= 1e-6) continue;
    while (offset < segment && traversed + offset <= end && arrows.length < config.ground_arrow_count) {
      const t = offset / segment;
      const x = a[0] + (b[0] - a[0]) * t, z = a[1] + (b[1] - a[1]) * t;
      const yaw = Math.atan2(b[0] - a[0], b[1] - a[1]);
      const dx = Math.sin(yaw), dz = Math.cos(yaw);
      const halfWidth = config.ground_arrow_scale[0]! * 0.5, halfLength = config.ground_arrow_scale[2]! * 0.52;
      // The whole chevron must fit on walkable ground, including bends and narrow docks.
      const fits = [-halfWidth, halfWidth].every(side => [-halfLength, halfLength].every(forward =>
        walkable(x + side * dz + forward * dx, z - side * dx + forward * dz)));
      if (fits) arrows.push({ x, z, yaw });
      offset += config.ground_arrow_spacing_m;
    }
    offset -= segment;
    traversed += segment;
  }
  return arrows;
}
