import {
  type BindGroup,
  type BindGroupLayout,
  type Buffer,
  type RenderPipeline,
  RhiError,
  type RhiRenderPassEncoder,
  type TextureFormat,
  type TextureView,
} from '@forgeax/engine-rhi';
import type { AssetHandle } from '@forgeax/engine-types';
import {
  bgBuf,
  bglBuf,
  bglSamp,
  bglTex,
  bgSamp,
  bgView,
  createFullscreenRenderPipeline,
  getOrInit,
  STAGE_F,
  STAGE_VF,
} from '../assembly/bgl-helpers';
import { getIblProbeBackgroundSource } from '../ibl/IblPipelineCache';
import type {
  _InternalRenderPipelineContext,
  RenderSystemInternals,
} from '../record/render-context';
import type { CameraSnapshot } from '../render-contract';
import { recordContext } from '../world/view-record-context';

export interface ProbeBackgroundResources {
  readonly pipeline: RenderPipeline;
  readonly layout: BindGroupLayout;
  readonly uniform: Buffer;
  readonly groups: WeakMap<TextureView, BindGroup>;
}

/** One shared buffer is sufficient: the probe owner schedules one face per frame. */
export async function createProbeBackgroundResources(
  runtime: RenderSystemInternals,
  format: TextureFormat,
): Promise<ProbeBackgroundResources | undefined> {
  const scope = recordContext(runtime).deviceScope;
  const source = getIblProbeBackgroundSource(scope);
  if (source === undefined) return undefined;
  const device = runtime.device;
  const label = 'reflection-probe-background';
  const descriptor = source.descriptor(label);
  const module =
    runtime.createShaderModule === undefined
      ? runtime.shaderModuleFactory?.createShaderModule(descriptor)
      : await runtime.createShaderModule(device, descriptor);
  if (module === undefined || !scope.isAlive() || runtime.device !== device) return undefined;
  const layout = device
    .createBindGroupLayout({
      entries: [
        bglTex(0, STAGE_F, 'float', 'cube'),
        bglSamp(1, STAGE_F),
        bglBuf(2, STAGE_VF, 'uniform', undefined, 80),
      ],
    })
    .unwrap();
  const pipeline = createFullscreenRenderPipeline(device, {
    label,
    layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }).unwrap(),
    module: module.unwrap(),
    vertexEntry: 'probe_background_vs',
    fragmentEntry: 'probe_background_fs',
    targets: [{ format }],
    depthStencil: {
      format: 'depth32float-stencil8',
      depthWriteEnabled: false,
      depthCompare: 'greater-equal',
    },
  }).unwrap();
  const uniform = device.createBuffer({ label, size: 80, usage: 0x40 | 0x08 }).unwrap();
  return { pipeline, layout, uniform, groups: new WeakMap() };
}

function probeBackgroundInputs(
  context: _InternalRenderPipelineContext,
  environmentCube: TextureView | undefined,
) {
  const skybox = context.skybox;
  const source = skybox ?? context.skylight;
  const image =
    source === undefined
      ? undefined
      : context.store.getCubemapGpuView(
          source.equirectHandle as AssetHandle<'equirect'>,
          context.world,
        );
  const skylightResources = context.pipelineState.skylightFallback;
  const view = environmentCube ?? image ?? skylightResources?.irradianceView;
  if (view === undefined || skylightResources == null) return;
  return { view, skybox, source, sampler: skylightResources.sampler };
}

/** Capture the scene's environment in the same raw HDR pass as its geometry. */
export function recordProbeBackground(
  resources: ProbeBackgroundResources | undefined,
  context: _InternalRenderPipelineContext,
  camera: CameraSnapshot,
  pass: RhiRenderPassEncoder,
  environmentCube?: TextureView,
): void {
  if (
    environmentCube === undefined &&
    context.skylight === undefined &&
    context.skybox === undefined
  )
    return;
  if (resources === undefined)
    throw new RhiError({
      code: 'shader-compile-failed',
      expected: 'the compiled probe environment background program',
      hint: 'rebuild the Engine shader manifest before enabling ReflectionProbe',
    });

  const inputs = probeBackgroundInputs(context, environmentCube);
  if (inputs === undefined) return;
  const { view, skybox, source, sampler } = inputs;
  const rotation =
    environmentCube === undefined ? (source?.rotation ?? [0, 0, 0, 1]) : [0, 0, 0, 1];
  const scale =
    environmentCube !== undefined || skybox !== undefined
      ? [1, 1, 1]
      : (context.skylight?.color.map((value) => value * (context.skylight?.intensity ?? 0)) ?? [
          0, 0, 0,
        ]);
  const pose = camera.world;
  context.runtime.device.queue
    .writeBuffer(
      resources.uniform,
      0,
      new Float32Array([
        pose[0] ?? 1,
        pose[1] ?? 0,
        pose[2] ?? 0,
        0,
        pose[4] ?? 0,
        pose[5] ?? 1,
        pose[6] ?? 0,
        0,
        pose[8] ?? 0,
        pose[9] ?? 0,
        pose[10] ?? 1,
        0,
        ...rotation,
        ...scale,
        0,
      ]),
    )
    .unwrap();
  const group = getOrInit(resources.groups, view, () =>
    context.runtime.device
      .createBindGroup({
        layout: resources.layout,
        entries: [bgView(0, view), bgSamp(1, sampler), bgBuf(2, resources.uniform)],
      })
      .unwrap(),
  );
  pass.setPipeline(resources.pipeline);
  pass.setBindGroup(0, group);
  pass.draw(3);
}
