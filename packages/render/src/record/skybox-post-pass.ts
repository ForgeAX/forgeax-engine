import type { ResolveContext } from '@forgeax/engine-render-graph';
import type { RhiRenderPassEncoder, TextureView } from '@forgeax/engine-rhi';
import type { AssetHandle } from '@forgeax/engine-types';
import { bgBuf, bgSamp, bgView } from '../assembly/bgl-helpers';
import { isFxaaAntialias } from '../components/camera';
import { RendererContractFailureError } from '../errors/render';
import { buildBeginRenderPassDescriptor } from '../pipeline-spec';
import { FXAA_POST_PROCESS_ID } from '../render-contract';
import { resolveOutputDither } from '../render-pipeline';
import { unwrapRhi } from './helpers';
import { getOrCreateFromChain } from './mesh-ssbo';
import type { _InternalRenderPipelineContext } from './render-context';
import { VIEW_UNIFORM_BYTES } from './view-ubo';

const SKYBOX_ROTATION_SCRATCH = new Float32Array(4);
const FXAA_PARAMS_SCRATCH = new Float32Array(4);

/**
 * Draws the cubemap background as a fullscreen triangle into the skybox graph
 * pass. The graph owns the HDR (or multisample HDR) attachment; disabled or
 * not-yet-uploaded skyboxes record nothing.
 */
export function encodeSkyboxPass(
  c: _InternalRenderPipelineContext,
  pass: RhiRenderPassEncoder,
  depthFormat?: GPUTextureFormat,
  colorFormat: GPUTextureFormat = 'rgba16float',
): void {
  const skyboxSnapshot = c.skyboxActive ? c.skybox : undefined;
  if (skyboxSnapshot === undefined) return;
  const { runtime, store, pipelineState } = c;
  const resources = pipelineState.perPassResources.getSkyboxResources?.();
  if (depthFormat !== undefined && resources?.skyboxScenePipeline === undefined)
    throw new RendererContractFailureError(
      'draw',
      'a scene sky requires its depth-compatible pipeline producer',
    );
  if (resources === undefined) return;
  const skyboxPipeline =
    depthFormat !== undefined
      ? resources.skyboxScenePipeline?.(c.msaaActive ? 4 : 1, depthFormat, colorFormat)
      : c.msaaActive
        ? resources.skyboxPipelineMsaa
        : resources.skyboxPipeline;
  const {
    skyboxBindGroupLayout: bgl,
    skyboxSampler: sampler,
    skyboxRotationBuffer: rotBuf,
  } = resources;
  if (skyboxPipeline == null || bgl === null || sampler === null || rotBuf === null) return;
  SKYBOX_ROTATION_SCRATCH.set(skyboxSnapshot.rotation);
  unwrapRhi(runtime.device.queue.writeBuffer(rotBuf, 0, SKYBOX_ROTATION_SCRATCH));
  const featureSource = skyboxSnapshot.featureEnvironment;
  const cubemapView = featureSource
    ? runtime.viewOwner?.preparedResolver.gpuWork.resolveTextureCube(
        featureSource.feature,
        featureSource.sky,
      )
    : store.getCubemapGpuView(skyboxSnapshot.equirectHandle as AssetHandle<'equirect'>, c.world);
  if (cubemapView === undefined) return;
  const skyboxBg = getOrCreateFromChain(
    c.frameState.postProcessBgCache,
    [cubemapView],
    'skybox',
    () =>
      unwrapRhi(
        runtime.device.createBindGroup({
          label: 'skybox-bg',
          layout: bgl,
          entries: [
            bgView(0, cubemapView),
            bgSamp(1, sampler),
            bgBuf(2, pipelineState.viewUniformBuffer, undefined, VIEW_UNIFORM_BYTES),
            bgBuf(3, rotBuf),
          ],
        }),
      ),
    c.bindGroupCounts,
  );
  pass.setPipeline(skyboxPipeline);
  pass.setBindGroup(0, skyboxBg);
  pass.draw(3);
}

export function recordFxaaPass(
  c: _InternalRenderPipelineContext,
  source: ResolveContext | TextureView,
  graphPass?: RhiRenderPassEncoder,
  paramsOverride?: Uint8Array,
  graphOutputFormat?: GPUTextureFormat,
): void {
  const { runtime, pipelineState, encoder, camera } = c;
  if (!isFxaaAntialias(camera.antialias) || runtime.getPostProcessParamsBuffer === undefined)
    return;
  const resources = pipelineState.perPassResources.getFxaaResources?.();
  if (resources === undefined) return;
  const {
    fxaaPipeline: defaultPipeline,
    fxaaBindGroupLayout: fxaaBglLayout,
    fxaaSampler,
  } = resources;
  if (defaultPipeline === null || fxaaBglLayout === null || fxaaSampler === null) return;
  const inputView =
    'resolve' in source
      ? ((source.resolve('input') ?? source.resolve('ldrColor')) as TextureView | undefined)
      : source;
  if (inputView === undefined) return;
  const fxaaParams = runtime.getPostProcessParamsBuffer(FXAA_POST_PROCESS_ID, 'write');
  if (fxaaParams === undefined) return;
  let params: Uint8Array | Float32Array;
  if (paramsOverride?.byteLength === 16) {
    params = paramsOverride;
  } else {
    FXAA_PARAMS_SCRATCH.fill(0);
    if (paramsOverride === undefined)
      FXAA_PARAMS_SCRATCH[0] = resolveOutputDither(c.frameState.installedPipelineConfig) ? 1 : 0;
    params = FXAA_PARAMS_SCRATCH;
  }
  unwrapRhi(runtime.device.queue.writeBuffer(fxaaParams, 0, params));
  const fxaaBg = getOrCreateFromChain(
    c.frameState.postProcessBgCache,
    [inputView, fxaaParams],
    'fxaa',
    () =>
      unwrapRhi(
        runtime.device.createBindGroup({
          label: 'fxaa-bg',
          layout: fxaaBglLayout,
          entries: [bgView(0, inputView), bgSamp(1, fxaaSampler), bgBuf(2, fxaaParams)],
        }),
      ),
    c.bindGroupCounts,
  );
  const fxaaColorFormat =
    graphPass !== undefined && graphOutputFormat !== undefined
      ? graphOutputFormat
      : runtime.device.caps.storageBuffer
        ? pipelineState.format
        : pipelineState.colorAttachmentFormat;
  let fxaaPass = graphPass;
  if (fxaaPass === undefined) {
    const fxaaOutputView = runtime.device.createTextureView(c.outputTarget().texture, {
      format: fxaaColorFormat as GPUTextureFormat,
    });
    if (!fxaaOutputView.ok) {
      runtime.errorRegistry.fire(fxaaOutputView.error);
      return;
    }
    fxaaPass = encoder.beginRenderPass(
      buildBeginRenderPassDescriptor(
        {
          colorFormats: [fxaaColorFormat as GPUTextureFormat],
          depthFormat: undefined,
          sampleCount: 1,
        },
        { colorViews: [fxaaOutputView.value] },
        'fxaa',
      ) as never,
    );
  }
  let fxaaPipeline = defaultPipeline;
  if (graphPass !== undefined && graphOutputFormat !== undefined) {
    const entry = runtime.lookupPostProcess?.(FXAA_POST_PROCESS_ID);
    const rebuilt =
      entry === undefined || runtime.getPostProcessPipeline === undefined
        ? null
        : runtime.getPostProcessPipeline(
            FXAA_POST_PROCESS_ID,
            fxaaBglLayout,
            [graphOutputFormat],
            entry,
          );
    if (rebuilt !== null) fxaaPipeline = rebuilt;
  }
  fxaaPass.setPipeline(fxaaPipeline);
  fxaaPass.setBindGroup(0, fxaaBg);
  fxaaPass.draw(3, 1, 0, 0);
  if (graphPass === undefined) fxaaPass.end();
}
