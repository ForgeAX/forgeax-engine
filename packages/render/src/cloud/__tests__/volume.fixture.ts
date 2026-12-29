import { World } from '@forgeax/engine-ecs';
import type { CloudCapabilities, KernelStandardPipelineFrame } from '@forgeax/engine-render-kernel';
import type { AssetHandle } from '@forgeax/engine-types';
import { volumeSettings } from '../authoring/material';
import { cloudMediumModule, encodeCloudRendererParameters } from '../authoring/renderer-program';
import {
  type CloudRenderSettings,
  VolumetricCloudLayer,
  VolumetricCloudRendering,
} from '../component';
import type { VolumeMaterialSettings } from '../contracts';
import type { CloudKernelLayer } from '../kernel-types';
import { extractCloudLighting } from '../lighting/environment';

export const cloudCaps: CloudCapabilities = {
  compute: true,
  storageTexture: true,
  rgba16floatStorageLoad: true,
  rg16floatStorageLoad: false,
  r16floatStorageLoad: false,
  rgba16floatRenderable: true,
  rg16floatRenderable: true,
  maxColorAttachments: 4,
  depthTextureLoad: true,
};

const body = `
fn evaluateVolume(ctx:VolumeContext, p:VolumeParameters, d:vec4f) -> VolumeSample {
  return VolumeSample(vec3f(d.w*p.density),vec3f(0.9),vec3f(0.001,0.0,0.0),0.7);
}
fn evaluateConservativeDensity(ctx:VolumeContext,p:VolumeParameters) -> vec4f {
  return vec4f(ctx.heightFraction,0.0,0.0,1.0);
}
fn evaluateVolumePhase(ctx:VolumeContext,p:VolumeParameters) -> vec3f {
  return vec3f(0.3,-0.2,0.4);
}
fn evaluateVolumeScattering(ctx:VolumeContext,p:VolumeParameters) -> vec3f {
  return vec3f(0.7,0.5,0.6);
}
fn evaluateEmptySpace(ctx:VolumeContext,p:VolumeParameters) -> f32 {
  return ctx.heightMeters + ctx.emptyRadiusMeters;
}`;

export function volumeLayer(
  settings: Partial<VolumeMaterialSettings> = {},
  rendering: Partial<CloudRenderSettings> = {},
): CloudKernelLayer {
  const world = new World();
  const owner = world
    .spawn(
      { component: VolumetricCloudLayer, data: {} },
      {
        component: VolumetricCloudRendering,
        data: { distanceToMaxSamplesMeters: 15000, ...rendering },
      },
    )
    .unwrap();
  const {
    enabled: _enabled,
    material: _material,
    materialInstance: _instance,
    ...layer
  } = world.get(owner, VolumetricCloudLayer).unwrap();
  const parameters = { density: { kind: 'scalar', unit: 'm^-1', default: 0.002 } } as const;
  const values = { density: 0.002 };
  const policy = volumeSettings(settings);
  const id = JSON.stringify(policy);
  return {
    ...layer,
    owner,
    rendering: world.get(owner, VolumetricCloudRendering).unwrap(),
    textures: [],
    blueNoise: undefined,
    blueNoiseAtlas: undefined,
    lighting: extractCloudLighting(world, [], undefined),
    material: {
      materialGuid: 'test-volume',
      materialHandle: 1 as AssetHandle<'cloud-material'>,
      materialRevision: 1,
      programIdentity: id,
      cookIdentity: id,
      settings: policy,
      values,
      textures: [],
      wgsl: cloudMediumModule(body, parameters, policy, {}),
      parameters: encodeCloudRendererParameters(parameters, values),
    },
  };
}

export function cloudFrame(
  viewHistoryKey = 'main',
  historyVersion = 0,
  preExposure = 1,
): KernelStandardPipelineFrame {
  const projection = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, -1, 0, 0, 0.1, 0]);
  return {
    width: 1287,
    height: 724,
    sampleCount: 1,
    preExposure,
    elapsedSeconds: 17,
    camera: {
      position: [0, 0, 0],
      viewHistoryKey,
      historyVersion,
      viewProj: projection,
      near: 0.1,
      projection: 'perspective',
    },
  } as unknown as KernelStandardPipelineFrame;
}
