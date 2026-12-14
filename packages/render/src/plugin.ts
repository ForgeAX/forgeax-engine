import type { Component, World } from '@forgeax/engine-ecs';
import type { Plugin } from '@forgeax/engine-plugin';
import { Terrain } from '@forgeax/engine-terrain';
import {
  AmbientOcclusion,
  Atmosphere,
  BarrelDistortion,
  Camera,
  CameraView,
  CapsuleShadow,
  CubeCamera,
  DepthOfField,
  DirectionalLight,
  DynamicResolution,
  Fog,
  Instances,
  Layer,
  LensEffects,
  LightFunction,
  Lines,
  MeshFilter,
  MeshRenderer,
  MotionBlur,
  PlanarReflection,
  PointLight,
  PointLightShadow,
  Points,
  PostProcessParams,
  RectAreaLight,
  ReflectionProbe,
  SceneInstance,
  ScreenSpaceReflection,
  ShadowParticipation,
  SkyboxBackground,
  Skylight,
  SortKey,
  SpotLight,
  SpriteAnimation,
  SpriteInstances,
  SpriteRegionOverride,
  StereoCamera,
  Tilemap,
  Visibility,
} from './components';
import { ClippingPlanes } from './components/clipping-planes';
import { GlyphText } from './components/glyph-text';
import { GpuMeshVertexSource } from './components/gpu-mesh-vertex-source';
import { LensFlare } from './components/lens-flare';
import { LightShafts } from './components/light-shafts';
import { MeshDrawParameters } from './components/mesh-draw-parameters';
import { Outline } from './components/outline';
import { RenderFeatureEnvironment } from './components/render-feature-environment';
import { RenderTargetEnvironment } from './components/render-target-environment';
import { VolumetricCloudLayer } from './components/volumetric-cloud-layer';
import { ProjectedDecal } from './decals/component';
import { Cloth, Flesh } from './deformation/component';
import { VolumetricFog } from './volume/component';

const RENDER_COMPONENTS: readonly Component[] = [
  AmbientOcclusion,
  Atmosphere,
  BarrelDistortion,
  LensEffects,
  LensFlare,
  LightShafts,
  ClippingPlanes,
  Outline,
  ProjectedDecal,
  Camera,
  CameraView,
  CapsuleShadow,
  ShadowParticipation,
  PlanarReflection,
  VolumetricCloudLayer,
  CubeCamera,
  DirectionalLight,
  DynamicResolution,
  DepthOfField,
  Fog,
  Cloth,
  Flesh,
  GlyphText,
  GpuMeshVertexSource,
  Instances,
  Layer,
  LightFunction,
  MeshDrawParameters,
  MeshFilter,
  Terrain,
  MeshRenderer,
  MotionBlur,
  PointLight,
  PointLightShadow,
  Points,
  Lines,
  PostProcessParams,
  RectAreaLight,
  ReflectionProbe,
  RenderFeatureEnvironment,
  RenderTargetEnvironment,
  SceneInstance,
  ScreenSpaceReflection,
  SkyboxBackground,
  Skylight,
  SortKey,
  SpotLight,
  SpriteAnimation,
  SpriteInstances,
  SpriteRegionOverride,
  StereoCamera,
  Tilemap,
  Visibility,
  VolumetricFog,
];

function registerRenderComponents(world: World): () => void {
  const leases = RENDER_COMPONENTS.map((component) =>
    world.components.register(component).unwrap(),
  );
  return () => {
    for (let index = leases.length - 1; index >= 0; index -= 1) leases[index]?.dispose();
  };
}

/** Install the built-in render ECS vocabulary in one World. */
export function renderComponentsPlugin(): Plugin {
  return {
    name: 'render-components',
    inject: ['world'],
    apply(ctx) {
      ctx.effect(() => registerRenderComponents(ctx.world), 'render/components');
    },
  };
}
