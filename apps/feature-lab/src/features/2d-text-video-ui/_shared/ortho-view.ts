import { AssetRegistry } from '@forgeax/engine/assets-runtime';
import type { EntityHandle, World } from '@forgeax/engine/ecs';
import { Camera, orthographic } from '@forgeax/engine/render';
import { Transform } from '@forgeax/engine/scene';
import type { AssetHandle, TextureAsset } from '@forgeax/engine/types';

export type Rgba = readonly [number, number, number, number];
export type TextureHandle = AssetHandle<'texture'>;

/** Scenes are laid out for this half-width; the half-height follows the canvas aspect so shapes stay undistorted. */
export const VIEW_HALF_WIDTH = (2 * 1400) / 720;

export function viewHalfHeight(canvas: HTMLCanvasElement): number {
  const width = canvas.clientWidth || canvas.width;
  const height = canvas.clientHeight || canvas.height;
  return width > 0 && height > 0 ? (VIEW_HALF_WIDTH * height) / width : 2;
}

export function textureAsset(
  width: number,
  height: number,
  pixel: (x: number, y: number) => Rgba,
): TextureAsset {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = pixel(x, y);
      const o = (y * width + x) * 4;
      data[o] = Math.round(r * 255);
      data[o + 1] = Math.round(g * 255);
      data[o + 2] = Math.round(b * 255);
      data[o + 3] = Math.round(a * 255);
    }
  }
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width, height } },
    format: 'rgba8unorm-srgb',
    data,
    colorSpace: 'srgb',
    mips: { kind: 'none' },
  } as TextureAsset;
}

export function texture(world: World, asset: TextureAsset): TextureHandle {
  const sceneAssets = world.assets;
  if (!(sceneAssets instanceof AssetRegistry))
    throw new Error('Scene requires its runtime asset owner');

  return sceneAssets.create(asset).unwrap() as TextureHandle;
}

export function spawnOrthoCamera(
  world: World,
  canvas: HTMLCanvasElement,
  data: Readonly<Record<string, unknown>> = {},
): EntityHandle {
  const halfHeight = viewHalfHeight(canvas);
  return world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 10] } },
      {
        component: Camera,
        data: {
          ...orthographic({
            left: -VIEW_HALF_WIDTH,
            right: VIEW_HALF_WIDTH,
            bottom: -halfHeight,
            top: halfHeight,
            near: 0.1,
            far: 100,
          }),
          clearColor: [0.08, 0.09, 0.12, 1],
          ...data,
        } as never,
      },
    )
    .unwrap() as EntityHandle;
}
