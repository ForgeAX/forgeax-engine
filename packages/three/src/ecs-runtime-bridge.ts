// Lazy-loaded ECS-interop runtime bridge for WebGPURenderer.
// Keeps @forgeax/engine-render, @forgeax/engine-runtime, @forgeax/engine-rhi-debug,
// @forgeax/engine-app, @forgeax/engine-ecs, and @forgeax/engine-scene out of the
// static @forgeax/engine/three bundle when applications run on direct-kernel.

import { createRhiInstrumentation } from '@forgeax/engine-app';
import {
  AMBIENT_OCCLUSION_QUALITY_HIGH,
  AMBIENT_OCCLUSION_QUALITY_LOW,
  AMBIENT_OCCLUSION_QUALITY_MEDIUM,
  AmbientOcclusion,
  ANTIALIAS_FXAA,
  ANTIALIAS_MSAA,
  ANTIALIAS_MSAA_FXAA,
  ANTIALIAS_NONE,
  buildCubeCameraFaceViews,
  CameraView,
  DEFAULT_STANDARD_PROFILE,
  LensEffects,
  MeshRenderer,
  Outline,
  OutlineOcclusionValue,
  PlanarReflection,
  type RenderProfile,
} from '@forgeax/engine-render';
import { attachRecorder } from '@forgeax/engine-rhi-debug';
import { constructRuntimeRendererHost } from '@forgeax/engine-runtime/internal/renderer-host';
import { ExternalTextures } from './external-textures';
import { ThreeGlslMaterials } from './glsl-materials';
import { prepareGlslMaterialTemplate, prepareMaterialPrograms } from './material-programs';
import { createThreePipeline } from './pipeline';
import { RenderTargets } from './render-targets';
import { forwardRendererEvents } from './renderer-events';
import { MultipassProjections } from './renderer-multipass';
import { SceneProjection } from './scene';
import { ThreeVolumetricFogProjection } from './volumetric-fog';

export const THREE_STANDARD_PROFILE: RenderProfile = {
  ...DEFAULT_STANDARD_PROFILE,
  ambientOcclusion: { ...DEFAULT_STANDARD_PROFILE.ambientOcclusion, enabled: false },
};

export const ecsRuntimeBridge = {
  AMBIENT_OCCLUSION_QUALITY_HIGH,
  AMBIENT_OCCLUSION_QUALITY_LOW,
  AMBIENT_OCCLUSION_QUALITY_MEDIUM,
  AmbientOcclusion,
  ANTIALIAS_FXAA,
  ANTIALIAS_MSAA,
  ANTIALIAS_MSAA_FXAA,
  ANTIALIAS_NONE,
  attachRecorder,
  buildCubeCameraFaceViews,
  CameraView,
  constructRuntimeRendererHost,
  createRhiInstrumentation,
  createThreePipeline,
  ExternalTextures,
  forwardRendererEvents,
  LensEffects,
  MeshRenderer,
  MultipassProjections,
  Outline,
  OutlineOcclusionValue,
  PlanarReflection,
  prepareGlslMaterialTemplate,
  prepareMaterialPrograms,
  RenderTargets,
  SceneProjection,
  THREE_STANDARD_PROFILE,
  ThreeGlslMaterials,
  ThreeVolumetricFogProjection,
};

export type EcsRuntimeBridge = typeof ecsRuntimeBridge;
