import { normalFromHeight, textureFrom } from '@forgeax/engine/modeling';
import { AssetGuid, definePack, definePackageId } from '@forgeax/engine/pack/source';
import { Materials } from '@forgeax/engine/render';
import { buildTerrainAssets } from '@forgeax/engine/terrain/cook';
import type { Asset, TerrainSource } from '@forgeax/engine/types';
import { ok } from '@forgeax/engine/types';
import { TIME_OF_DAY } from '../shared/time-of-day.ts';
import { clamp01, fbm2, mix, ridged2, smoothstep, worley2 } from './noise.ts';

/**
 * Round 40, dawn: the gorge walls under shot 2's walkway are wet dark rock (concept), not the
 * pale granite of the sunlit morning; read as smooth grey extrusions (round 39 reviews).
 */
const WET_ROCK = TIME_OF_DAY === 'dawn';
import { surfaceWeights, TERRAIN, TERRAIN_ORIGIN, terrainHeightAt } from './terrain-field.ts';

export const TERRAIN_PACKAGE = definePackageId('019fb7ce-4100-7000-8000-000000000000');
const guid = (key: string) => AssetGuid.format(AssetGuid.derive(TERRAIN_PACKAGE, key));

type Rgb = readonly [number, number, number];
const lerp3 = (a: Rgb, b: Rgb, t: number): Rgb => [mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t)];

interface LayerRecipe {
  /** Metres covered by one repeat of the layer textures. */
  readonly period: number;
  readonly roughness: number;
  readonly normalStrength: number;
  /** Tileable height in [0, 1] at tile coordinates (u, v) in [0, 1). */
  readonly height: (u: number, v: number) => number;
  /** Linear albedo from tile coordinates and the height. */
  readonly color: (u: number, v: number, h: number) => Rgb;
}

const SIZE = 512;
const P = 8; // base lattice period: every octave tiles the texture exactly

const LAYERS: Record<string, LayerRecipe> = {
  grass: {
    period: 6,
    roughness: 0.92,
    normalStrength: 2.2,
    height: (u, v) => {
      const blades = 1 - worley2(u * 64, v * 64, 7, 64).d;
      const clumps = fbm2(u * P, v * P, 4, 3, P) * 0.5 + 0.5;
      return clamp01(clumps * 0.6 + blades * 0.4);
    },
    color: (u, v, h) => {
      const dry = smoothstep(0.35, 0.75, fbm2(u * P * 2, v * P * 2, 3, 21, P * 2) * 0.5 + 0.5);
      const c = lerp3([0.045, 0.115, 0.018], [0.16, 0.19, 0.05], dry * 0.6);
      const lit = 0.55 + 0.75 * h;
      return [c[0] * lit, c[1] * lit, c[2] * lit];
    },
  },
  rock: {
    period: 14,
    roughness: WET_ROCK ? 0.6 : 0.78,
    normalStrength: 5,
    height: (u, v) => {
      const strata = Math.sin((v + 0.12 * fbm2(u * P, v * P, 3, 31, P)) * Math.PI * 2 * 9) * 0.5 + 0.5;
      const cracks = smoothstep(0.02, 0.16, worley2(u * 12, v * 12, 33, 12).edge);
      const grain = ridged2(u * P * 2, v * P * 2, 4, 35, P * 2);
      return clamp01((strata * 0.3 + grain * 0.7) * (0.35 + 0.65 * cracks));
    },
    color: (u, v, h) => {
      const tone = fbm2(u * P, v * P, 4, 37, P) * 0.5 + 0.5;
      // Granite: cool grey, darker in the cracks, with moss in patches and pale lichen.
      const c = lerp3([0.1, 0.1, 0.1], [0.28, 0.27, 0.255], tone);
      const mossy = smoothstep(0.62, 0.78, fbm2(u * P * 4, v * P * 4, 3, 41, P * 4) * 0.5 + 0.5) * 0.25;
      const lichen = smoothstep(0.62, 0.8, fbm2(u * P * 4, v * P * 4, 3, 39, P * 4) * 0.5 + 0.5) * 0.3;
      const base = lerp3(lerp3(c, [0.07, 0.1, 0.035], mossy), [0.3, 0.31, 0.26], lichen);
      // Wet: darker, the cracks near black, so the relief reads in tone.
      const lit = WET_ROCK ? 0.22 + 1.0 * h * h : 0.45 + 0.85 * h;
      return [base[0] * lit, base[1] * lit, base[2] * lit];
    },
  },
  soil: {
    period: 5,
    roughness: 0.95,
    normalStrength: 3.2,
    height: (u, v) => {
      const pebbles = 1 - smoothstep(0.1, 0.42, worley2(u * 28, v * 28, 51, 28).d);
      const dirt = fbm2(u * P * 2, v * P * 2, 5, 53, P * 2) * 0.5 + 0.5;
      return clamp01(dirt * 0.55 + pebbles * 0.45);
    },
    color: (u, v, h) => {
      const cell = worley2(u * 28, v * 28, 51, 28);
      const pebble = 1 - smoothstep(0.1, 0.42, cell.d);
      const earth = lerp3([0.1, 0.066, 0.04], [0.21, 0.155, 0.1], fbm2(u * P, v * P, 4, 55, P) * 0.5 + 0.5);
      const stone = lerp3([0.2, 0.19, 0.18], [0.36, 0.33, 0.29], cell.id);
      const c = lerp3(earth, stone, pebble * 0.85);
      const lit = 0.6 + 0.6 * h;
      return [c[0] * lit, c[1] * lit, c[2] * lit];
    },
  },
  snow: {
    period: 9,
    roughness: 0.55,
    normalStrength: 1.4,
    height: (u, v) => {
      const drift = Math.sin((u * 5 + fbm2(u * P, v * P, 3, 71, P) * 0.6) * Math.PI * 2) * 0.5 + 0.5;
      return clamp01(drift * 0.4 + (fbm2(u * P * 4, v * P * 4, 3, 73, P * 4) * 0.5 + 0.5) * 0.6);
    },
    color: (_u, _v, h) => {
      const s = 0.72 + 0.2 * h;
      return [s * 0.95, s * 0.97, s];
    },
  },
  // Round 37: the floor of the closed forest beyond the lake of shot 1, seen between crowns
  // from 300 to 650 m: dark needle litter, moss and the shade of undergrowth, close to the
  // canopy's own dark green so a gap reads as forest depth and not bare ground.
  duff: {
    period: 7,
    roughness: 0.95,
    normalStrength: 2.4,
    height: (u, v) => clamp01(fbm2(u * P * 2, v * P * 2, 4, 81, P * 2) * 0.5 + 0.5),
    color: (u, v, h) => {
      const moss = smoothstep(0.4, 0.75, fbm2(u * P, v * P, 3, 83, P) * 0.5 + 0.5);
      const c = lerp3([0.022, 0.03, 0.016], [0.03, 0.055, 0.02], moss);
      const lit = 0.6 + 0.6 * h;
      return [c[0] * lit, c[1] * lit, c[2] * lit];
    },
  },
};

function layerAssets(name: string, recipe: LayerRecipe): Record<string, Asset> {
  const field = new Float32Array(SIZE * SIZE);
  for (let y = 0; y < SIZE; y++)
    for (let x = 0; x < SIZE; x++) field[y * SIZE + x] = recipe.height(x / SIZE, y / SIZE);
  const at = (x: number, y: number) => field[y * SIZE + x] ?? 0;
  const albedo = textureFrom(
    SIZE,
    SIZE,
    (x, y) => {
      const c = recipe.color(x / SIZE, y / SIZE, at(x, y));
      return [c[0], c[1], c[2], 1];
    },
    { colorSpace: 'srgb' },
  ).unwrap();
  const normal = normalFromHeight(SIZE, SIZE, at, recipe.normalStrength).unwrap();
  return {
    [`texture/${name}/albedo`]: albedo,
    [`texture/${name}/normal`]: normal,
    [`layer/${name}`]: Materials.standard({
      baseColor: [1, 1, 1, 1],
      baseColorTexture: guid(`texture/${name}/albedo`),
      normalTexture: guid(`texture/${name}/normal`),
      metallic: 0,
      roughness: recipe.roughness,
    }),
  };
}

function terrainSource(): TerrainSource {
  const { columns, rows, spacing } = TERRAIN;
  const heights = new Float32Array(columns * rows);
  for (let z = 0; z < rows; z++)
    for (let x = 0; x < columns; x++)
      heights[z * columns + x] = terrainHeightAt(TERRAIN_ORIGIN + x * spacing, TERRAIN_ORIGIN + z * spacing);
  const h = (x: number, z: number) =>
    heights[Math.max(0, Math.min(rows - 1, z)) * columns + Math.max(0, Math.min(columns - 1, x))] ?? 0;
  const names = Object.keys(LAYERS);
  const weights = new Float32Array(columns * rows * names.length);
  for (let z = 0; z < rows; z++)
    for (let x = 0; x < columns; x++) {
      const wx = TERRAIN_ORIGIN + x * spacing;
      const wz = TERRAIN_ORIGIN + z * spacing;
      const height = h(x, z);
      const slope = Math.hypot(h(x + 1, z) - h(x - 1, z), h(x, z + 1) - h(x, z - 1)) / (2 * spacing);
      const w = surfaceWeights(wx, wz, height, slope);
      const i = (z * columns + x) * names.length;
      weights[i] = w.grass;
      weights[i + 1] = w.rock;
      weights[i + 2] = w.soil;
      weights[i + 3] = w.snow;
      weights[i + 4] = w.duff;
    }
  return {
    columns,
    rows,
    spacing,
    subsectionVertices: TERRAIN.subsectionVertices,
    heights,
    weights,
    layers: names.map((name) => ({
      material: guid(`layer/${name}`),
      blend: 'weight' as const,
      period: LAYERS[name]?.period ?? 8,
    })),
  };
}

export default definePack({
  schemaVersion: '2.0.0',
  packageId: TERRAIN_PACKAGE,
  name: 'Highlands / Terrain',
  build: () => {
    const authors: Record<string, Asset> = {};
    for (const [name, recipe] of Object.entries(LAYERS)) Object.assign(authors, layerAssets(name, recipe));
    const built = buildTerrainAssets(
      terrainSource(),
      guid,
      Object.fromEntries(Object.entries(authors).map(([key, value]) => [guid(key), value])),
    );
    return built.ok ? ok({ ...authors, ...built.value }) : built;
  },
});
