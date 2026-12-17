// A wall with three boxes straight behind it and two beside it, under a camera looking down -Z,
// for the execution tiers: the same plugin runs on the Host and as an Engine Worker bootstrap,
// so a test can ask each tier what the GPU occlusion test left undrawn.

import { createBoxGeometry } from '@forgeax/engine-geometry';
import type { Plugin } from '@forgeax/engine-plugin';
import { Camera, Materials, MeshFilter, MeshRenderer, perspective } from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';

type Box = readonly [x: number, y: number, z: number, sx: number, sy: number, sz: number];

const BOXES: readonly Box[] = [
  [0, 0, -8, 6, 5, 0.5],
  [0, 0, -13, 1, 1, 1],
  [-2, 0.5, -15, 1.5, 1, 1],
  [1.5, -1, -12, 0.5, 0.5, 0.5],
  [8, 0, -13, 1, 1, 1],
  [-8, 0, -13, 1, 1, 1],
];
/** Boxes the wall hides completely. */
export const OCCLUSION_TIERS_HIDDEN = 3;
export const OCCLUSION_TIERS_OBJECTS = BOXES.length;

export const occlusionTiersPlugin: Plugin = {
  name: 'occlusion-tiers-fixture',
  inject: ['world', 'assets'],
  apply(ctx) {
    const world = ctx.world;
    const assets = ctx.assets;
    if (assets === undefined) throw Error('Missing runtime asset owner');
    const mesh = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
    BOXES.forEach(([x, y, z, sx, sy, sz], index) => {
      const shade = 0.2 + 0.12 * index;
      world
        .spawn(
          { component: Transform, data: { pos: [x, y, z], scale: [sx, sy, sz] } },
          { component: MeshFilter, data: { assetHandle: mesh } },
          {
            component: MeshRenderer,
            data: {
              materials: [assets.create(Materials.unlit([shade, 1 - shade, 0.5, 1])).unwrap()],
            },
          },
        )
        .unwrap();
    });
    world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 0] } },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 2, aspect: 1, near: 0.1, far: 100 }),
            tonemap: 0,
            antialias: 0,
            clearColor: [0, 0, 1, 1],
          },
        },
      )
      .unwrap();
  },
};
