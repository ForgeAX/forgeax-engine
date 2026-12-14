// The components a render World holds: what the kernel render frontend reads, declared once so
// a split Render Worker can keep a replica of them (`@forgeax/engine-ecs/replica`).
//
// Not replicated: SceneInstance (instantiation state owned by the simulation World),
// GpuMeshVertexSource, RenderFeatureEnvironment and RenderTargetEnvironment (bound to
// process-local GPU resources), and the derived light and shadow rows the frontend rebuilds.

import { type Component, Disabled } from '@forgeax/engine-ecs';
import { Skin } from '@forgeax/engine-geometry/skinning';
import {
  ChildOf,
  GlobalTransform,
  Mobility,
  MorphWeights,
  Transform,
  WaterBodyInstance,
  WaterExclusionVolume,
  WaterFluidImpulseStream,
  WaterFluidSimulation,
  WaterTerrainProvider,
  WaterZoneInstance,
} from '@forgeax/engine-scene';
import { Terrain } from '@forgeax/engine-terrain';
import { AmbientOcclusion } from '../components/ambient-occlusion';
import { Atmosphere } from '../components/atmosphere';
import { BarrelDistortion } from '../components/barrel-distortion';
import { Camera } from '../components/camera';
import { CameraView } from '../components/camera-view';
import { CapsuleShadow } from '../components/capsule-shadow';
import { ClippingPlanes } from '../components/clipping-planes';
import { CubeCamera } from '../components/cube-camera';
import { DepthOfField } from '../components/depth-of-field';
import { DirectionalLight } from '../components/directional-light';
import { DynamicResolution } from '../components/dynamic-resolution';
import { Fog } from '../components/fog';
import { GlyphText } from '../components/glyph-text';
import { Instances } from '../components/instances';
import { Layer } from '../components/layer';
import { LensEffects } from '../components/lens-effects';
import { LensFlare } from '../components/lens-flare';
import { LightFunction } from '../components/light-function';
import { LightShafts } from '../components/light-shafts';
import { Lines } from '../components/lines';
import { MeshDrawParameters } from '../components/mesh-draw-parameters';
import { MeshFilter } from '../components/mesh-filter';
import { MeshRenderer } from '../components/mesh-renderer';
import { MotionBlur } from '../components/motion-blur';
import { Outline } from '../components/outline';
import { PlanarReflection } from '../components/planar-reflection';
import { PointLight } from '../components/point-light';
import { PointLightShadow } from '../components/point-light-shadow';
import { Points } from '../components/points';
import { PostProcessParams } from '../components/post-process-params';
import { RectAreaLight } from '../components/rect-area-light';
import { ReflectionProbe } from '../components/reflection-probe';
import { ScreenSpaceReflection } from '../components/screen-space-reflection';
import { ShadowParticipation } from '../components/shadow-participation';
import { SkyboxBackground } from '../components/skybox-background';
import { Skylight } from '../components/skylight';
import { SortKey } from '../components/sort-key';
import { SpotLight } from '../components/spot-light';
import { SpriteAnimation } from '../components/sprite-animation';
import { SpriteInstances } from '../components/sprite-instances';
import { SpriteRegionOverride } from '../components/sprite-region-override';
import { StereoCamera } from '../components/stereo-camera';
import { Tilemap } from '../components/tilemap';
import { Visibility } from '../components/visibility';
import { VolumetricCloudLayer } from '../components/volumetric-cloud-layer';
import { ProjectedDecal } from '../decals/component';
import { VolumetricFog } from '../volume/component';

/** Order is part of the replica contract: both sides declare this exact list. */
export const RENDER_WORLD_COMPONENTS: readonly Component[] = Object.freeze([
  Disabled,
  Transform,
  GlobalTransform,
  ChildOf,
  Mobility,
  MorphWeights,
  WaterBodyInstance,
  WaterZoneInstance,
  WaterTerrainProvider,
  WaterExclusionVolume,
  WaterFluidImpulseStream,
  WaterFluidSimulation,
  Skin,
  Terrain,
  AmbientOcclusion,
  Atmosphere,
  BarrelDistortion,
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
  LightShafts,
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
  SpriteAnimation,
  SpriteInstances,
  SpriteRegionOverride,
  StereoCamera,
  Tilemap,
  Visibility,
  VolumetricCloudLayer,
  VolumetricFog,
] as Component[]);
