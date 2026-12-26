import { GameConfig, type FishMeshFamily } from './game-config.ts';
import { seabedMeshHeight, seabedPlan, type ReefHabitat } from '../geometry/seabed-ecology.ts';
import { seeded } from '../geometry/reference-mesh.ts';
import type { FishSkinPalette } from '../materials/realistic-fish-skin.ts';
import { dryLand } from './harbor-navigation.ts';

const config = GameConfig.seabedEcology;
export type ReefFishVariant = { readonly id: string; readonly family: FishMeshFamily; readonly palette: FishSkinPalette };
export const reefFishVariants = config.reef_fish_variants as unknown as readonly ReefFishVariant[];

type Point = readonly [number, number];
type PatrolPath = {
  readonly points: readonly Point[];
  readonly distances: readonly number[];
  readonly bedHeights: readonly number[];
  readonly length: number;
};

export type ReefFish = {
  readonly key: string;
  readonly habitat: ReefHabitat;
  readonly variant: ReefFishVariant;
  readonly lengthM: number;
  readonly path: PatrolPath;
  readonly startDistance: number;
  readonly direction: number;
  readonly cruiseSpeed: number;
  readonly speedVariation: number;
  readonly speedRate: number;
  readonly speedPhase: number;
  readonly depthOffset: number;
  readonly depthFraction: number;
  readonly bobRate: number;
  readonly bobPhase: number;
  readonly wagRate: number;
  readonly wagPhase: number;
};

const TWO_PI = Math.PI * 2;
const range = (values: readonly number[], rng: () => number) => values[0]! + (values[1]! - values[0]!) * rng();
const randomAngle = (rng: () => number) => rng() * TWO_PI;
const wrap = (value: number, period: number) => ((value % period) + period) % period;
const smooth = (t: number) => t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t);

/** Periodic cubic B-spline: continuous tangents and a curve inside the waypoints' convex hull. */
function patrolPoint(points: readonly Point[], parameter: number) {
  const u = wrap(parameter, points.length);
  const i = Math.floor(u), t = u - i;
  const a = points[(i + points.length - 1) % points.length]!, b = points[i]!;
  const c = points[(i + 1) % points.length]!, d = points[(i + 2) % points.length]!;
  const t2 = t * t, t3 = t2 * t;
  const wa = (1 - t) ** 3 / 6, wb = (4 - 6 * t2 + 3 * t3) / 6;
  const wc = (1 + 3 * t + 3 * t2 - 3 * t3) / 6, wd = t3 / 6;
  const da = -((1 - t) ** 2) / 2, db = (3 * t2 - 4 * t) / 2;
  const dc = (1 + 2 * t - 3 * t2) / 2, dd = t2 / 2;
  return {
    x: a[0] * wa + b[0] * wb + c[0] * wc + d[0] * wd,
    z: a[1] * wa + b[1] * wb + c[1] * wc + d[1] * wd,
    dx: a[0] * da + b[0] * db + c[0] * dc + d[0] * dd,
    dz: a[1] * da + b[1] * db + c[1] * dc + d[1] * dd,
  };
}

function clearanceHeight(habitat: ReefHabitat, lengthM: number, x: number, z: number, bedY: number): number {
  const bed = bedY + config.reef_fish_bottom_clearance_m;
  let lower = bed;
  for (const obstacle of habitat.objects) {
    const footprint = obstacle.radius * config.feature_coral_extent_factor + lengthM * 0.5;
    const distance = Math.hypot(x - obstacle.x, z - obstacle.z);
    const weight = 1 - smooth((distance - footprint) / config.reef_fish_avoidance_feather_m);
    const top = obstacle.y + obstacle.height + config.reef_fish_bottom_clearance_m;
    lower = Math.max(lower, bed + (top - bed) * weight);
  }
  return lower;
}

function patrolWaypoints(habitat: ReefHabitat, rng: () => number, centered: boolean): Point[] {
  const extent = habitat.center.radius + (centered ? 0 : range(config.reef_fish_habitat_margin_m, rng));
  const offset = centered ? 0 : extent * range(config.reef_fish_route_center_offset_fraction_range, rng);
  const homeAngle = randomAngle(rng);
  const homeX = habitat.center.x + Math.cos(homeAngle) * offset;
  const homeZ = habitat.center.z + Math.sin(homeAngle) * offset;
  const available = extent - offset;
  const radius = Math.min(available, extent * range(config.reef_fish_route_radius_fraction_range, rng));
  const count = Math.round(range(config.reef_fish_route_waypoint_count_range, rng));
  const heading = randomAngle(rng);
  return Array.from({ length: count }, (_, i): Point => {
    const angle = heading + (i + (rng() - 0.5) * config.reef_fish_route_angular_jitter_fraction) * TWO_PI / count;
    const r = Math.min(available, radius * (1 + (rng() * 2 - 1) * config.reef_fish_route_radial_jitter_fraction));
    return [homeX + Math.cos(angle) * r, homeZ + Math.sin(angle) * r];
  });
}

/** Bake arc length and terrain once, so individual fish need no per-frame terrain searches. */
function bakePath(points: readonly Point[], habitat: ReefHabitat, lengthM: number) {
  const distances: number[] = [];
  const bedHeights: number[] = [];
  const sampleCount = config.reef_fish_path_samples;
  let length = 0, safe = true;
  let previous = patrolPoint(points, 0);
  const ceiling = -config.reef_fish_surface_clearance_m - config.reef_fish_wave_margin_m;
  for (let i = 0; i <= sampleCount; i++) {
    const point = patrolPoint(points, i / sampleCount * points.length);
    const { x, z } = point;
    length += Math.hypot(x - previous.x, z - previous.z);
    const bedY = seabedMeshHeight(x, z);
    if (dryLand(x, z) || clearanceHeight(habitat, lengthM, x, z, bedY) > ceiling) safe = false;
    distances.push(length);
    bedHeights.push(bedY);
    previous = point;
  }
  return { path: { points, distances, bedHeights, length }, safe };
}

function makePatrolPath(habitat: ReefHabitat, lengthM: number, rng: () => number): PatrolPath {
  for (let attempt = 0; attempt < config.reef_fish_route_attempt_count; attempt++) {
    const candidate = bakePath(patrolWaypoints(habitat, rng, false), habitat, lengthM);
    if (candidate.safe) return candidate.path;
  }
  return bakePath(patrolWaypoints(habitat, rng, true), habitat, lengthM).path;
}

/** Each resident has its own seeded patrol, starting point, heading, cruising speed and depth. */
export function reefFishPlan(habitats: readonly ReefHabitat[]): ReefFish[] {
  const rng = seeded(config.seed + 1);
  const fish: ReefFish[] = [];
  if (!reefFishVariants.length) return fish;
  for (const [reefIndex, habitat] of habitats.entries()) {
    for (let member = 0; member < habitat.fishCount; member++) {
      const lengthM = range(config.reef_fish_length_range_m, rng);
      const path = makePatrolPath(habitat, lengthM, rng);
      fish.push({
        key: `reef_fish_${habitat.id}_${member}`,
        habitat, variant: reefFishVariants[(reefIndex + member) % reefFishVariants.length]!, lengthM, path,
        startDistance: rng() * path.length,
        direction: rng() < 0.5 ? -1 : 1,
        cruiseSpeed: range(config.reef_fish_swim_speed_range_mps, rng),
        speedVariation: range(config.reef_fish_speed_variation_fraction_range, rng),
        speedRate: range(config.reef_fish_speed_variation_rate_range_rad_s, rng),
        speedPhase: randomAngle(rng),
        depthOffset: (rng() - 0.5) * config.reef_fish_depth_variation_m,
        depthFraction: range(config.reef_fish_depth_fraction_range, rng),
        bobRate: config.reef_fish_bob_hz * range(config.reef_fish_motion_rate_multiplier_range, rng),
        bobPhase: randomAngle(rng),
        wagRate: config.reef_fish_tail_wag_hz * range(config.reef_fish_motion_rate_multiplier_range, rng),
        wagPhase: randomAngle(rng),
      });
    }
  }
  return fish;
}

/** Serialize the patrols alongside the fishing plugin, sharing habitat geometry per school. */
export function bakeReefPatrols() {
  const { habitats } = seabedPlan();
  const fish = reefFishPlan(habitats);
  return habitats.map(habitat => ({
    habitat,
    members: fish.filter(member => member.habitat === habitat).map(({ habitat: _, ...member }) => member),
  }));
}

export function reefFishHorizontalAt(fish: ReefFish, time: number) {
  const { path, direction, cruiseSpeed, speedVariation, speedRate, speedPhase } = fish;
  const wave = time * speedRate + speedPhase;
  // Integrate speed variation to avoid jumping along the path when a fish accelerates.
  const drift = speedVariation * (Math.sin(wave) - Math.sin(speedPhase)) / speedRate;
  const distance = wrap(fish.startDistance + direction * cruiseSpeed * (time + drift), path.length);
  let low = 0, high = path.distances.length - 1;
  while (high - low > 1) {
    const mid = (low + high) >>> 1;
    if (path.distances[mid]! > distance) high = mid;
    else low = mid;
  }
  const a = path.distances[low]!, b = path.distances[high]!;
  const fraction = (distance - a) / Math.max(b - a, 1e-6);
  const point = patrolPoint(path.points, (low + fraction) / (path.distances.length - 1) * path.points.length);
  return {
    x: point.x, z: point.z,
    yaw: Math.atan2(point.dx * direction, point.dz * direction),
    speed: cruiseSpeed * (1 + speedVariation * Math.cos(wave)),
    bedY: path.bedHeights[low]! + (path.bedHeights[high]! - path.bedHeights[low]!) * fraction,
  };
}

export function reefFishAt(fish: ReefFish, horizontal: ReturnType<typeof reefFishHorizontalAt>, time: number, waterY: number) {
  const { x, z, yaw, speed, bedY } = horizontal;
  const habitat = fish.habitat;
  const lower = clearanceHeight(habitat, fish.lengthM, x, z, bedY);
  const upper = waterY - config.reef_fish_surface_clearance_m;
  const bobPhase = time * fish.bobRate + fish.bobPhase;
  const target = habitat.center.y + habitat.center.height * fish.depthFraction + fish.depthOffset + Math.sin(bobPhase) * config.reef_fish_bob_m;
  return {
    position: [x, Math.min(upper, Math.max(lower, target)), z] as [number, number, number],
    yaw: yaw + Math.sin(time * fish.wagRate + fish.wagPhase) * config.reef_fish_tail_sway_rad,
    pitch: -Math.atan2(Math.cos(bobPhase) * config.reef_fish_bob_m * fish.bobRate, speed) * 0.35,
    visible: lower <= upper,
  };
}
