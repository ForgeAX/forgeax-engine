import {
  type BindingSetBuilder,
  type DynamicTextureId,
  type KernelAssetApi,
  type KernelGraphFrameResources,
  type KernelPipelineTargets,
  type KernelStandardLightInput,
  TemporalHistoryPool,
} from '@forgeax/engine-render-kernel';
import { KernelClusterLightingBuilder } from '@forgeax/engine-shader/kernel-frame';
import { cloudCaps, cloudFrame, volumeLayer } from '../../__tests__/volume.fixture';
import { cloudMediumModule } from '../../authoring/renderer-program';
import type { CloudKernelLayer, CloudRenderContext } from '../../kernel-types';
import { cloudVolumeWgsl } from '../../kernel-wgsl';
import { CloudLighting } from '../lighting';

export function lightingScene(initial: CloudKernelLayer) {
  const context = { layer: initial };
  const assets = {} as KernelAssetApi;
  const lighting = new CloudLighting(assets, context as CloudRenderContext, {
    capabilities: cloudCaps,
    historyPool: new TemporalHistoryPool(assets),
  });
  function publish(layer: CloudKernelLayer) {
    context.layer = layer;
    lighting.setLayer(layer).unwrap();
  }
  publish(initial);
  return { lighting, publish };
}

// Exercise the actual light admission, texture ABI and per-view binding path.
export function volumeGrid(lights: readonly KernelStandardLightInput[], clustered: boolean) {
  const layer = volumeLayer(
    { advanced: true, octaves: 2 },
    { enableLocalLightsSampling: true, localLightsShadowSampleCount: 4 },
  );
  const { lighting } = lightingScene({ ...layer, lighting: { ...layer.lighting, lights } });
  const frame = cloudFrame();
  const camera = clustered
    ? {
        ...frame.camera,
        view: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
        far: 1000,
      }
    : frame.camera;
  const grid = new KernelClusterLightingBuilder();
  const stats = grid.build(lights, camera, frame.width, frame.height, undefined, {
    x: 2,
    y: 2,
    z: 2,
  });
  const table = grid.packFallbackTexture(lights, undefined, undefined, true);
  const bytes = grid.getFallbackTextureBytes(table.height);
  const uniforms = new Map<number, Float32Array>();
  const bindings = new Map<number, number>();
  const slices: Float32Array[] = [];
  const set = {
    bindUniformSlice(slot: number, offset: number) {
      uniforms.set(slot, slices[offset] as Float32Array);
    },
    bindDynamicTexture(slot: number, id: number) {
      bindings.set(slot, id);
    },
    bindTexture() {},
    bindSampler() {},
  } as unknown as BindingSetBuilder;
  const resources = {
    writeUniform(data: Float32Array) {
      return { offset: slices.push(data.slice()) - 1, length: data.byteLength };
    },
  } as unknown as KernelGraphFrameResources;
  const targets = {
    extras: {},
    extraMeta: {},
    setExtraMeta(key: string, value: unknown) {
      Object.assign(this.extraMeta, { [key]: value });
    },
  };
  const pipeline = targets as unknown as KernelPipelineTargets;
  lighting.reads(pipeline);
  lighting.bind(
    set,
    resources,
    {
      ...frame,
      camera,
      lights,
      volumeLightGrid: table,
      fallbackClusterTexId: 91 as DynamicTextureId,
      forwardLightCounts: stats,
    },
    pipeline,
  );
  lighting.commit();
  const inspection = lighting.inspect();
  lighting.dispose();
  return { table, bytes, uniforms, bindings, inspection, layer, pipeline };
}

export function localProbe(clustered: boolean) {
  // Row 513 is the only active emitter; neither a 16 nor a 64 KiB UBO can
  // represent the former rounded-up light array. d=100 m, sigma=.01 / m.
  const points = Array.from({ length: 513 }, (_, i) => ({
    id: i + 1,
    kind: 'point' as const,
    position: [0, 6100, -100] as const,
    color: [1, 1, 1] as const,
    intensity: 8 * Math.PI * (10000 + 0.0001),
    volumetricScatteringIntensity: i === 512 ? 0.5 : 0,
  }));
  const grid = volumeGrid(points, clustered);
  const material = grid.layer.material;
  const wgsl = cloudMediumModule(
    `
var<private> evaluations:u32;
fn evaluateVolumePhase(ctx:VolumeContext,p:VolumeParameters)->vec3f {return vec3f(0);}
fn evaluateVolumeScattering(ctx:VolumeContext,p:VolumeParameters)->vec3f {return vec3f(0.7,0.5,0.6);}
fn evaluateVolume(ctx: VolumeContext,p:VolumeParameters,density:vec4f)->VolumeSample {
  evaluations++;
  return VolumeSample(vec3f(p.extinction),vec3f(1),vec3f(0),1.0);
}`,
    { extinction: { kind: 'scalar', unit: 'm^-1', default: 0.01 } },
    material.settings,
    {},
  );
  const source =
    cloudVolumeWgsl({ ...material, wgsl }, 'main', false, grid.pipeline) +
    `
@group(0) @binding(30) var<storage,read_write> output:vec4f;
@compute @workgroup_size(1) fn main(){
  let dir=vec3f(0,0,-1);
  let point=cloud_volume_context(vec3f(0,6000,-100),dir,0.0);
  let L=cloud_local_lighting(point,dir,vec3f(0.7,0.5,0.6));
  output=vec4f(L[0].x,L[1].x,L[2].x,f32(evaluations));
}`;
  return { ...grid, source };
}
