// One flat Terrain with a single emissive red layer under a camera looking straight down, for the
// execution tiers: the same plugin runs on the Host and as an Engine Worker bootstrap, so a test
// can ask each tier for the picture.

import type { Plugin } from '@forgeax/engine-plugin';
import { Camera, perspective } from '@forgeax/engine-render';
import { defaultAssetDecoderContributions } from '@forgeax/engine-runtime';
import { Transform } from '@forgeax/engine-scene';
import { Terrain } from '@forgeax/engine-terrain';
import { installTerrainAssetHooks, terrainContribution } from '@forgeax/engine-terrain/assets';
import { installTerrainRenderHostBridge } from '@forgeax/engine-terrain/render';
import { type AssetDecoderContributionRef, standardSurfaceParameters } from '@forgeax/engine-types';

installTerrainAssetHooks();
installTerrainRenderHostBridge();
export const terrainTiersAssetDecoders: readonly AssetDecoderContributionRef[] = [
  ...defaultAssetDecoderContributions,
  terrainContribution as unknown as AssetDecoderContributionRef,
];

export const terrainTiersPlugin: Plugin = {
  name: 'terrain-tiers-fixture',
  inject: ['world', 'assets'],
  apply(ctx) {
    const world = ctx.world;
    const assets = ctx.assets;
    if (assets === undefined) throw Error('Missing runtime asset owner');
    // A host that already installed Terrain refuses the second registration; either way it is known.
    world.components.register(Terrain);
    world
      .spawn(
        {
          component: Transform,
          data: { pos: [0, 3, 0], quat: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2] },
        },
        {
          component: Camera,
          data: {
            ...perspective({ fov: 1, aspect: 1, near: 0.1, far: 100 }),
            tonemap: 0,
            antialias: 0,
            clearColor: [0, 0, 1, 1],
          },
        },
      )
      .unwrap();
    const white = assets
      .create({
        kind: 'texture',
        format: 'rgba8unorm',
        colorSpace: 'linear',
        shape: { viewDimension: '2d', extent: { width: 1, height: 1 } },
        mips: { kind: 'none' },
        data: new Uint8Array([255, 255, 255, 255]),
      })
      .unwrap();
    const layer = assets
      .create({
        kind: 'material',
        parameters: standardSurfaceParameters([
          { name: 'baseColorTexture', type: 'texture' },
          { name: 'emissiveTexture', type: 'texture' },
        ]),
        colorSpace: 'linear',
        values: {
          baseColor: [1, 0, 0, 1],
          emissive: [1, 0, 0],
          emissiveIntensity: 1,
          baseColorTexture: white,
          emissiveTexture: white,
        },
        passes: [{ name: 'forward', program: { module: 'forgeax_material::standard' } }],
      })
      .unwrap();
    const terrain = assets
      .create({
        kind: 'terrain',
        columns: 2,
        rows: 2,
        subsectionVertices: 2,
        spacing: 2,
        heights: new Float32Array(4),
        weights: new Float32Array([1, 1, 1, 1]),
        layers: [{ material: layer, blend: 'weight' as const }],
        materialEncoding: { kind: 'weights' },
      })
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: [-1, 0, -1] } },
        { component: Terrain, data: { asset: terrain, forcedLod: 0 } },
      )
      .unwrap();
  },
};
