import type { MeshAsset } from '@forgeax/engine/types';
import { GameConfig, HarborReference } from '../shared/game-config.ts';
import { dockedBoatBoarding } from '../shared/harbor-boarding.ts';
import { inRect, onSeawall } from '../shared/harbor-navigation.ts';
import { groundHeightGame, groundMeshCoordinates, hexToLinearRgb, valueNoise } from '../shared/island-layout.ts';
import { Batches, MeshBatch, seeded, type Vec } from './reference-mesh.ts';

const config = GameConfig.seabedEcology;
const coralTypes = ['branch', 'mound', 'plate'] as const;
type CoralType = typeof coralTypes[number];
export type SeabedObject = {
  x: number;
  y: number;
  z: number;
  radius: number;
  height: number;
  yaw: number;
  seed: number;
  kind: 'rock' | CoralType;
  featured?: boolean;
};
export type ReefHabitat = {
  readonly id: string;
  readonly center: SeabedObject;
  readonly spreadM: number;
  readonly fishCount: number;
  readonly objects: readonly SeabedObject[];
};
export type SeabedPlan = { rocks: SeabedObject[]; corals: SeabedObject[]; habitats: ReefHabitat[] };

/** Keep distant habitat meshes independent so the renderer can cull them by region. */
export function seabedRegions(plan: SeabedPlan) {
  return config.zones.flatMap((zone, index) => {
    const belongs = ({ x, z }: SeabedObject) => inRect(x, z, zone.bounds)
      && !config.zones.slice(0, index).some(earlier => inRect(x, z, earlier.bounds));
    return ([['rocks', plan.rocks], ['coral', plan.corals]] as const).map(([material, objects]) => ({
      key: index === 0 ? material : `${material}_${index}`,
      material,
      objects: objects.filter(belongs),
    })).filter(region => region.objects.length > 0);
  });
}

const seabedGrid = groundMeshCoordinates();
const seabedGridHeights = new Float64Array(seabedGrid.length ** 2).fill(NaN);

function seabedVertexHeight(ix: number, iz: number): number {
  const index = iz * seabedGrid.length + ix;
  const cached = seabedGridHeights[index]!;
  if (!Number.isNaN(cached)) return cached;
  const height = groundHeightGame(seabedGrid[ix]!, seabedGrid[iz]!);
  seabedGridHeights[index] = height;
  return height;
}

function cellIndex(value: number): number {
  let low = 0, high = seabedGrid.length - 1;
  while (high - low > 1) {
    const mid = (low + high) >>> 1;
    if (seabedGrid[mid]! > value) high = mid;
    else low = mid;
  }
  return low;
}

/** Sample the same two triangles used by the inner island and outer seabed mesh. */
export function seabedMeshHeight(x: number, z: number): number {
  const extent = seabedGrid[seabedGrid.length - 1]!;
  if (Math.abs(x) > extent || Math.abs(z) > extent) return groundHeightGame(x, z);
  const ix = cellIndex(x), iz = cellIndex(z);
  const x0 = seabedGrid[ix]!, x1 = seabedGrid[ix + 1]!;
  const z0 = seabedGrid[iz]!, z1 = seabedGrid[iz + 1]!;
  const u = (x - x0) / (x1 - x0), v = (z - z0) / (z1 - z0);
  const a = seabedVertexHeight(ix, iz);
  const c = seabedVertexHeight(ix + 1, iz + 1);
  if (u <= v) {
    const b = seabedVertexHeight(ix, iz + 1);
    return a + (b - a) * v + (c - b) * u;
  }
  const d = seabedVertexHeight(ix + 1, iz);
  return a + (d - a) * u + (c - d) * v;
}

const inRange = (value: number, range: readonly number[]) => value >= range[0]! && value <= range[1]!;
const rangeValue = (range: readonly number[], rng: () => number) => range[0]! + (range[1]! - range[0]!) * rng();
const rangeCount = (range: readonly number[], rng: () => number) => Math.floor(rangeValue([range[0]!, range[1]! + 1], rng));
const weightedIndex = (weights: readonly number[], rng: () => number): number => {
  let roll = rng() * 10000;
  for (let i = 0; i < weights.length; i++) {
    roll -= weights[i]!;
    if (roll < 0) return i;
  }
  return weights.length - 1;
};

/** A stratified, seeded distribution, plus clusters of coral attached to reef substrate. */
export function seabedPlan(): SeabedPlan {
  const rng = seeded(config.seed);
  const rocks: SeabedObject[] = [], corals: SeabedObject[] = [];
  const habitats: ReefHabitat[] = [];
  const [boatX, , boatZ] = dockedBoatBoarding().pivot;
  const patchDensity = (x: number, z: number) =>
    config.patch_density_floor + (1 - config.patch_density_floor) * valueNoise(x * config.patch_scale_per_m, z * config.patch_scale_per_m);

  const place = (kind: SeabedObject['kind'], x: number, z: number, radius: number, height: number): SeabedObject | undefined => {
    const rockExtent = Math.max(config.rock_aspect_range[1]!, 1 / config.rock_aspect_range[0]!) * (1 + config.rock_irregularity);
    const footprint = kind === 'rock' ? radius * rockExtent : radius * config.feature_coral_extent_factor;
    const clearance = footprint + config.structure_clearance_m;
    if (HarborReference.walk.rectangles.some(rect => inRect(x, z, rect, -clearance)) || onSeawall(x, z, clearance)) return;
    if ((kind !== 'rock' || radius >= config.reef_base_radius_range_m[0]!) &&
        Math.hypot(x - boatX, z - boatZ) < config.boat_reef_clearance_m + footprint) return;

    const y = seabedMeshHeight(x, z);
    if (!inRange(-y, kind === 'rock' ? config.rock_depth_range_m : config.coral_depth_range_m)) return;
    const edgeHeights = [
      seabedMeshHeight(x - footprint, z), seabedMeshHeight(x + footprint, z),
      seabedMeshHeight(x, z - footprint), seabedMeshHeight(x, z + footprint), y,
    ];
    const highest = Math.max(...edgeHeights);
    const lowest = Math.min(...edgeHeights);
    if (highest + height > -config.minimum_cover_m || (highest - lowest) / (footprint * 2) > config.max_slope) return;
    return { kind, x, y, z, radius, height, yaw: rng() * Math.PI * 2, seed: Math.floor(rng() * 4294967296) };
  };

  const addRock = (x: number, z: number, radius: number): void => {
    const rock = place('rock', x, z, radius, radius * rangeValue(config.rock_height_ratio_range, rng));
    if (rock) rocks.push(rock);
  };

  for (const reef of config.featured_reefs) {
    const [x, z] = reef.center as [number, number];
    const kind = coralTypes.find(type => type === reef.kind);
    if (!kind || !config.zones.some(zone => inRect(x, z, zone.bounds))) continue;
    const feature = place(kind, x, z, reef.radiusM, reef.heightM);
    if (!feature) continue;
    feature.featured = true;
    corals.push(feature);
    const objects: SeabedObject[] = [feature];
    if (rng() * 10000 < config.reefBaseProbabilityTenThousand) {
      const base = place('rock', x, z, rangeValue(config.reef_base_radius_range_m, rng), feature.height * config.feature_foundation_height_ratio);
      if (base) { rocks.push(base); objects.push(base); }
    }

    const spread = reef.spreadM ?? config.reef_cluster_radius_m;
    const count = rangeCount(config.reef_colonies_range, rng);
    const orientation = rng() * Math.PI * 2;
    for (let i = 0; i < count; i++) {
      const angle = orientation + (i + rng() * 0.48) / count * Math.PI * 2;
      const offset = feature.radius * 0.80 + rng() * Math.max(0, spread - feature.radius * 0.80);
      const px = x + Math.cos(angle) * offset, pz = z + Math.sin(angle) * offset;
      if (!config.zones.some(zone => inRect(px, pz, zone.bounds))) continue;
      const satelliteKind = coralTypes[weightedIndex(config.coralTypeProbabilityTenThousand, rng)]!;
      const coral = place(satelliteKind, px, pz, rangeValue(config.coral_radius_range_m, rng), rangeValue(config.coral_height_range_m, rng));
      if (coral) { corals.push(coral); objects.push(coral); }
    }
    habitats.push({ id: reef.id, center: feature, spreadM: spread, fishCount: reef.fishCount, objects });
  }

  for (const [index, zone] of config.zones.entries()) {
    const [xmin, xmax, zmin, zmax] = zone.bounds as [number, number, number, number];
    const inEarlierZone = (x: number, z: number) => config.zones.slice(0, index).some(other => inRect(x, z, other.bounds));
    const scatter = (spacing: number, probability: number, add: (x: number, z: number) => void) => {
      for (let z = zmin; z < zmax; z += spacing) for (let x = xmin; x < xmax; x += spacing) {
        const px = x + rng() * Math.min(spacing, xmax - x);
        const pz = z + rng() * Math.min(spacing, zmax - z);
        if (inEarlierZone(px, pz) || rng() * 10000 >= probability * patchDensity(px, pz)) continue;
        add(px, pz);
      }
    };
    scatter(zone.rockSpacingM, zone.rockProbabilityTenThousand, (x, z) => {
      if (habitats.some(reef => Math.hypot(x - reef.center.x, z - reef.center.z) < reef.center.radius)) return;
      const band = weightedIndex(config.rockSizeProbabilityTenThousand, rng);
      addRock(x, z, rangeValue(config.rock_radius_bands_m[band]!, rng));
    });
  }
  return { rocks, corals, habitats };
}

function paletteColor(palette: readonly string[], rng: () => number): Vec {
  return hexToLinearRgb(palette[Math.floor(rng() * palette.length)]!);
}

function paint(batch: MeshBatch, start: number, color: Vec, variation: number, rng: () => number, tip?: SeabedObject) {
  for (let i = start; i < batch.vertices.length / 8; i++) {
    const h = tip ? Math.max(0, Math.min(1, (batch.vertices[i * 8 + 1]! - tip.y) / tip.height)) : 0;
    const brightness = (1 + (rng() - 0.5) * variation) * (1 + h * (config.coral_tip_brightness - 1));
    batch.colors.push(...color.map(channel => Math.min(1, channel * brightness)));
    if (tip) {
      const repeat = Math.max(1, config.coral_texture_repeats_per_m * tip.radius);
      batch.vertices[i * 8 + 6]! *= repeat;
      batch.vertices[i * 8 + 7]! *= repeat;
    }
  }
}

function appendStone(batch: MeshBatch, rock: SeabedObject) {
  const rng = seeded(rock.seed);
  const start = batch.vertices.length / 8;
  const sides = config.rock_sides;
  const aspect = rangeValue(config.rock_aspect_range, rng);
  const bottom = rock.y - Math.min(config.surface_embed_m, rock.height * 0.24);
  const profiles = [[0, 0.70], [0.27, 1.0], [0.69, 0.80], [0.94, 0.31]] as const;
  const shape = Array.from({ length: sides }, () => 1 + (rng() * 2 - 1) * config.rock_irregularity);
  const rings = profiles.map(([level, width], ring) => shape.map((irregularity, i): Vec => {
    const angle = rock.yaw + (i + (ring % 2) * 0.16) / sides * Math.PI * 2;
    const r = rock.radius * width * irregularity;
    const elevation = level + (irregularity - 1) * 0.09 * Math.sin(Math.PI * level);
    return [rock.x + Math.cos(angle) * r * aspect, bottom + rock.height * elevation, rock.z + Math.sin(angle) * r / aspect];
  }));
  for (let ring = 0; ring < rings.length - 1; ring++) for (let i = 0; i < sides; i++) {
    const j = (i + 1) % sides;
    batch.triangle(rings[ring]![i]!, rings[ring + 1]![i]!, rings[ring]![j]!);
    batch.triangle(rings[ring]![j]!, rings[ring + 1]![i]!, rings[ring + 1]![j]!);
  }
  const top: Vec = [rock.x, bottom + rock.height, rock.z];
  for (let i = 0; i < sides; i++) batch.triangle(rings[3]![i]!, top, rings[3]![(i + 1) % sides]!);
  paint(batch, start, paletteColor(config.rock_palette, rng), config.rock_color_variation, rng);
}

function appendBranchingCoral(batch: MeshBatch, coral: SeabedObject, rng: () => number) {
  const count = rangeCount(coral.featured ? config.featured_branch_count_range : config.branch_count_range, rng);
  const tube = (a: Vec, b: Vec, r: number, taper: number) => batch.tube(a, b, r, r * taper, config.branch_sides);
  for (let i = 0; i < count; i++) {
    const angle = coral.yaw + (i + rng() * 0.42) / count * Math.PI * 2;
    // Interleave broad, low branches with upright growth inside the colony.
    const reach = 0.38 + rng() * 0.62;
    const r = coral.radius * reach, h = coral.height * (0.68 + (1 - reach) * 0.38 + rng() * 0.13);
    const point = (radial: number, level: number, a = angle): Vec =>
      [coral.x + Math.cos(a) * r * radial, coral.y + h * level, coral.z + Math.sin(a) * r * radial];
    const root: Vec = [coral.x + Math.cos(angle) * r * 0.26, coral.y - config.surface_embed_m, coral.z + Math.sin(angle) * r * 0.26];
    const elbow = point(0.42, 0.32, angle + (rng() - 0.5) * 0.32);
    const shoulder = point(0.68, 0.58, angle + (rng() - 0.5) * 0.55);
    const crown = point(0.84, 0.81, angle + (rng() - 0.5) * 0.48);
    const tip = point(0.90, 0.96, angle + (rng() - 0.5) * 0.56);
    const width = coral.radius * rangeValue(config.branch_radius_fraction_range, rng);
    tube(root, elbow, width, 0.82);
    tube(elbow, shoulder, width * 0.82, 0.73);
    tube(shoulder, crown, width * 0.60, 0.72);
    tube(crown, tip, width * 0.43, 0.48);
    const forks = rangeCount(config.branch_forks_range, rng);
    for (let k = 0; k < forks; k++) {
      const side = k % 2 === 0 ? -1 : 1;
      const forkOrigin = k === 0 ? elbow : shoulder;
      const forkAngle = angle + side * (0.48 + rng() * 0.55);
      const forkLevel = k === 0 ? 0.56 : 0.76;
      const fork = point(0.64 + rng() * 0.19, forkLevel, forkAngle);
      const forkWidth = width * (k === 0 ? 0.60 : 0.48);
      tube(forkOrigin, fork, forkWidth, 0.74);
      const shoot = point(0.77 + rng() * 0.17, forkLevel + 0.14 + rng() * 0.08, forkAngle + side * 0.17);
      tube(fork, shoot, forkWidth * 0.74, 0.48);
      const twig = point(0.62 + rng() * 0.35, forkLevel + 0.12 + rng() * 0.08, forkAngle - side * 0.28);
      tube(fork, twig, forkWidth * 0.60, 0.42);
    }
  }
}

function appendMoundCoral(batch: MeshBatch, coral: SeabedObject, rng: () => number) {
  const dome = (x: number, z: number, radius: number, height: number, phase: number) => batch.surface((u, v) => {
    const angle = u * Math.PI * 2 + phase;
    const polar = Math.PI * 0.5 * v;
    const contour = Math.sin(angle * 5 + phase) * 0.07 * Math.sin(polar);
    const channel = Math.sin(angle * config.mound_ridge_count + polar * 21 + Math.sin(angle * 3 + polar * 9) * 3);
    const ridge = 1 + contour + channel * config.mound_ridge_strength * Math.sin(polar);
    const r = radius * Math.sin(polar) * ridge;
    return [
      x + r * Math.cos(angle),
      coral.y - config.surface_embed_m + height * Math.cos(polar) * (1 + contour * 0.5 + channel * config.mound_ridge_strength * 0.18),
      z + r * Math.sin(angle),
    ];
  }, config.mound_segments, config.mound_rings);
  dome(coral.x, coral.z, coral.radius * 0.72, coral.height * 0.96, coral.yaw);
  const count = rangeCount(config.mound_lobes_range, rng);
  for (let i = 0; i < count; i++) {
    const angle = coral.yaw + (i + rng() * 0.25) / count * Math.PI * 2;
    const offset = coral.radius * (0.42 + rng() * 0.12);
    dome(coral.x + Math.cos(angle) * offset, coral.z + Math.sin(angle) * offset,
      coral.radius * (0.36 + rng() * 0.13), coral.height * (0.43 + rng() * 0.29), angle);
  }
}

function appendPlateCoral(batch: MeshBatch, coral: SeabedObject, rng: () => number) {
  const count = rangeCount(config.plate_layers_range, rng);
  const base: Vec = [coral.x, coral.y - config.surface_embed_m, coral.z];
  batch.tube(base, [coral.x, coral.y + coral.height * 0.82, coral.z], coral.radius * 0.11, coral.radius * 0.055, config.branch_sides);
  for (let layer = 0; layer < count; layer++) {
    const level = (layer + 1) / count;
    const radius = coral.radius * (1.0 - level * 0.40) * (0.88 + rng() * 0.17);
    const phase = coral.yaw + layer * 1.3;
    const offset = radius * (0.08 + rng() * 0.13);
    const cx = coral.x + Math.cos(phase) * offset, cz = coral.z + Math.sin(phase) * offset;
    batch.surface((u, v) => {
      const angle = u * Math.PI * 2 + phase;
      const rim = 1 + (Math.sin(angle * 5 + phase) * 0.7 + Math.sin(angle * 9 - phase) * 0.3) * config.plate_rim_strength;
      const r = radius * (0.025 + 0.975 * v) * rim;
      const y = coral.y + coral.height * (level * 0.74 + v * v * (0.16 + Math.sin(angle * 4 + phase) * 0.055)
        + v * Math.sin(angle - phase) * 0.045);
      return [cx + r * Math.cos(angle), y, cz + r * Math.sin(angle)];
    }, config.plate_segments, config.plate_radial_segments);
  }
}

export function buildSeabedEcologyMeshes(): Record<string, MeshAsset> {
  const batches = new Batches();
  for (const region of seabedRegions(seabedPlan())) {
    const batch = batches.get(region.key);
    for (const item of region.objects) {
      if (item.kind === 'rock') { appendStone(batch, item); continue; }
      const rng = seeded(item.seed);
      const start = batch.vertices.length / 8;
      if (item.kind === 'branch') appendBranchingCoral(batch, item, rng);
      else if (item.kind === 'mound') appendMoundCoral(batch, item, rng);
      else appendPlateCoral(batch, item, rng);
      const palette = item.kind === 'branch' ? config.branch_palette : item.kind === 'mound' ? config.mound_palette : config.plate_palette;
      paint(batch, start, paletteColor(palette, rng), config.coral_color_variation, rng, item);
    }
  }
  return batches.assets('mesh/seabed');
}
