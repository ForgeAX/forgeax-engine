import type { Component, World } from '@forgeax/engine-ecs';
import type { Plugin } from '@forgeax/engine-plugin';
import { Terrain } from '@forgeax/engine-terrain';
import {
  AmbientOcclusion,
  Atmosphere,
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
  LocalExposure,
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
  Visibility,
} from './components';
import { GlyphText } from './components/glyph-text';
import {
  ClippingPlanes,
  GpuMeshVertexSource,
  LensFlare,
  MeshDrawParameters,
  ProjectedDecal,
  RenderFeatureEnvironment,
  RenderTargetEnvironment,
} from './components/index';
import { Outline } from './components/outline.js';
import { VolumetricCloudLayer } from './components/volumetric-cloud-layer';
import { Cloth, Flesh } from './deformation/feature';
import { VolumetricFog } from './volume/component';

const RENDER_COMPONENTS: readonly Component[] = [
  Outline,
  AmbientOcclusion,
  Atmosphere,
  LensEffects,
  LensFlare,
  ClippingPlanes,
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
  LocalExposure,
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
export function renderComponentsPlugin(): Plugin {
  return {
    name: 'render-components',
    inject: ['world'],
    apply(ctx) {
      ctx.effect(() => registerRenderComponents(ctx.world), 'render/components');
    },
  };
}
