import { type Component, Disabled } from '@forgeax/engine-ecs';
import { Skin } from '@forgeax/engine-geometry/skinning';
import {
  AmbientOcclusion,
  Atmosphere,
  Camera,
  CameraView,
  CapsuleShadow,
  ClippingPlanes,
  CubeCamera,
  DepthOfField,
  DirectionalLight,
  DynamicResolution,
  Fog,
  Instances,
  Layer,
  LensEffects,
  LensFlare,
  LightFunction,
  Lines,
  LocalExposure,
  MeshDrawParameters,
  MeshFilter,
  MeshRenderer,
  MotionBlur,
  Outline,
  PlanarReflection,
  PointLight,
  PointLightShadow,
  Points,
  PostProcessParams,
  ProjectedDecal,
  RectAreaLight,
  ReflectionProbe,
  ScreenSpaceReflection,
  ShadowParticipation,
  SkyboxBackground,
  Skylight,
  SortKey,
  SpotLight,
  Visibility,
  VolumetricCloudLayer,
  VolumetricCloudRendering,
  VolumetricFog,
} from '@forgeax/engine-render';
import { GlyphText } from '@forgeax/engine-render/authoring';
import {
  getRegisteredRenderWorldExtensionComponents,
  getRegisteredRenderWorldExtensionRevision,
} from '@forgeax/engine-render/internal';
import * as pkg0 from '@forgeax/engine-scene';
export const RENDER_WORLD_COMPONENTS: readonly Component[] = Object.freeze([
  Disabled,
  pkg0.Transform,
  pkg0.GlobalTransform,
  pkg0.ChildOf,
  pkg0.Cloth,
  pkg0.Flesh,
  pkg0.Mobility,
  pkg0.MorphWeights,
  Skin,
  AmbientOcclusion,
  Atmosphere,
  Camera,
  CameraView,
  CapsuleShadow,
  ClippingPlanes,
  CubeCamera,
  DepthOfField,
  DirectionalLight,
  DynamicResolution,
  Fog,
  GlyphText,
  Instances,
  Layer,
  LensEffects,
  LensFlare,
  LightFunction,
  Lines,
  MeshDrawParameters,
  MeshFilter,
  MeshRenderer,
  MotionBlur,
  Outline,
  PlanarReflection,
  PointLight,
  PointLightShadow,
  Points,
  PostProcessParams,
  ProjectedDecal,
  RectAreaLight,
  ReflectionProbe,
  ScreenSpaceReflection,
  ShadowParticipation,
  SkyboxBackground,
  Skylight,
  SortKey,
  SpotLight,
  Visibility,
  VolumetricCloudLayer,
  VolumetricCloudRendering,
  VolumetricFog,
  LocalExposure,
] as Component[]);

let cachedExtensionRev = -1;
let cachedResolvedComponents: readonly Component[] = RENDER_WORLD_COMPONENTS;

export function getRenderWorldComponents(): readonly Component[] {
  const rev = getRegisteredRenderWorldExtensionRevision();
  if (rev !== cachedExtensionRev) {
    const ext = getRegisteredRenderWorldExtensionComponents();
    cachedResolvedComponents =
      ext.length === 0
        ? RENDER_WORLD_COMPONENTS
        : Object.freeze([...RENDER_WORLD_COMPONENTS, ...ext]);
    cachedExtensionRev = rev;
  }
  return cachedResolvedComponents;
}
