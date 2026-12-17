import type { World } from '@forgeax/engine/ecs';
import {
  ANTIALIAS_FXAA,
  BLOOM_ENABLED,
  BarrelDistortion,
  Camera,
  DepthOfField,
  DirectionalLight,
  DirectionalShadowFilterValue,
  Skylight,
  TONEMAP_ACES_FILMIC,
} from '@forgeax/engine/render';
import { createFullscreenRenderFeature } from '@forgeax/engine/render/authoring';
import { createRenderer } from '@forgeax/engine/runtime';
import { Transform } from '@forgeax/engine/scene';

export function spawnCameraAndLights(world: World) {
  const camera = world
    .spawn(
      { component: Transform, data: { pos: [0, 3, 8] } },
      {
        component: Camera,
        data: {
          fov: (50 * Math.PI) / 180,
          near: 0.1,
          far: 1000,
          tonemap: TONEMAP_ACES_FILMIC,
          antialias: ANTIALIAS_FXAA,
          bloom: BLOOM_ENABLED,
          bloomThreshold: 1,
          bloomIntensity: 0.25,
        },
      },
      { component: DepthOfField, data: { focusDistance: 8, fStop: 2.8 } },
      { component: BarrelDistortion, data: { strength: 0.08 } },
    )
    .unwrap();

  const sun = world
    .spawn({
      component: DirectionalLight,
      data: {
        direction: [-0.4, -0.8, -0.4],
        intensity: 8,
        castShadow: true,
        shadowFilter: DirectionalShadowFilterValue.pcssMedium,
      },
    })
    .unwrap();

  const sky = world.spawn({ component: Skylight, data: { intensity: 0.5 } }).unwrap();
  return { camera, sun, sky };
}

export async function createRendererWithFullscreenPost(
  canvas: HTMLCanvasElement,
  vignetteWgsl: string,
) {
  const vignetteFeature = createFullscreenRenderFeature({
    identity: 'example/vignette',
    stage: 'after-output',
    source: vignetteWgsl,
  });
  return createRenderer(canvas, { features: [vignetteFeature] });
}
