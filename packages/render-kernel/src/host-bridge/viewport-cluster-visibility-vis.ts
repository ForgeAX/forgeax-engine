// Fullscreen Cluster LOD & Visibility Buffer debug visualizer pass for KernelViewportOutputController.
// Zero cost in 'lit' mode (installed only when viewport output feature is active and guarded by when()).

import type {
  ClusterLodBatchDispatchPlan,
  KernelStandardPipelineFrame,
} from '@forgeax/engine-shader/kernel-srp';
import { buildClusterVisibilityViewportWgsl } from '@forgeax/engine-shader/kernel-srp';
import type { KernelAssetApi } from '../contract.js';
import {
  TEXTURE_FORMAT_R32_UINT,
  TEXTURE_FORMAT_RG32_UINT,
  TEXTURE_FORMAT_RGBA32_UINT,
  type TextureFormatCode,
} from '../dynamic-texture.js';
import { type KernelError, ok, type Result } from '../errors.js';
import type {
  KernelGraphBufferHandle,
  KernelGraphTextureHandle,
  KernelGraphTextureRef,
  KernelPipelineTargets,
  KernelRenderGraphBuilderLike,
} from '../graph/types.js';
import type { BindingSetId, BufferId, ShaderProgramId, TextureId } from '../handles.js';
import { forEachClusterTriangleRange } from '../pipeline/cluster-triangle-ids.js';
import {
  isClusterOrVisibilityViewportMode,
  type ViewportOutputMode,
} from './contracts/viewport-output-contract.js';

export interface ClusterVisibilityVisOwned {
  readonly shader: ShaderProgramId;
  triangleShader?: ShaderProgramId | undefined;
  readonly createTriangleShader: () => ShaderProgramId | undefined;
  readonly dummyU32: TextureId;
  readonly dummyRg32u: TextureId;
  readonly dummyRgba32u: TextureId;
  readonly uboU32: Uint32Array;
  readonly uboF32: Float32Array;
  readonly uboBytes: Uint8Array;
}

export function clusterVisibilityModeIndex(mode: ViewportOutputMode): number {
  switch (mode) {
    case 'visibility-triangles':
      return 0;
    case 'visibility-material-bins':
      return 1;
    case 'visibility-draw-rows':
      return 2;
    case 'visibility-overview':
      return 3;
    case 'cluster-lod-clusters':
      return 4;
    case 'cluster-lod-groups':
      return 5;
    case 'cluster-lod-levels':
      return 6;
    case 'cluster-lod-error':
      return 7;
    case 'cluster-lod-overview':
      return 8;
    case 'geometry-routing':
      return 9;
    default:
      return -1;
  }
}

export function createClusterVisibilityVisResources(
  assets: KernelAssetApi,
  hdrFormat: GPUTextureFormat,
  featureName: string,
): ClusterVisibilityVisOwned | undefined {
  const sh = assets.registerShaderProgram({
    code: buildClusterVisibilityViewportWgsl(),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${featureName}.cluster-visibility`,
  });
  if (!sh.ok) return undefined;

  const createdTex: TextureId[] = [];
  const rollback = (): undefined => {
    assets.destroyShaderProgram(sh.value);
    for (const t of createdTex) assets.destroyTexture(t);
    return undefined;
  };

  for (const [fmt, n, tag] of [
    [TEXTURE_FORMAT_R32_UINT, 4, 'cv-dummy-r32u'],
    [TEXTURE_FORMAT_RG32_UINT, 8, 'cv-dummy-rg32u'],
    [TEXTURE_FORMAT_RGBA32_UINT, 16, 'cv-dummy-rgba32u'],
  ] as const) {
    const r = assets.createTexture(
      {
        width: 1,
        height: 1,
        format: fmt as TextureFormatCode,
        usage: 0x06,
        label: `${featureName}.${tag}`,
      },
      new Uint8Array(n),
    );
    if (!r.ok) return rollback();
    createdTex.push(r.value);
  }

  const uboBuf = new ArrayBuffer(48);
  return {
    shader: sh.value,
    createTriangleShader: () => {
      const result = assets.registerShaderProgram({
        code: buildClusterVisibilityViewportWgsl(true),
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        colorFormats: [hdrFormat],
        label: `${featureName}.cluster-triangles`,
      });
      return result.ok ? result.value : undefined;
    },
    dummyU32: createdTex[0] as TextureId,
    dummyRg32u: createdTex[1] as TextureId,
    dummyRgba32u: createdTex[2] as TextureId,
    uboU32: new Uint32Array(uboBuf),
    uboF32: new Float32Array(uboBuf),
    uboBytes: new Uint8Array(uboBuf),
  };
}

export function destroyClusterVisibilityVisResources(
  assets: KernelAssetApi,
  res: ClusterVisibilityVisOwned | undefined,
): void {
  if (res === undefined) return;
  assets.destroyShaderProgram(res.shader);
  if (res.triangleShader !== undefined) assets.destroyShaderProgram(res.triangleShader);
  assets.destroyTexture(res.dummyU32);
  assets.destroyTexture(res.dummyRg32u);
  assets.destroyTexture(res.dummyRgba32u);
}

export function installClusterVisibilityVisPass(args: {
  readonly builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;
  readonly targets: KernelPipelineTargets;
  readonly outHandle: KernelGraphTextureHandle;
  readonly cvOwned: ClusterVisibilityVisOwned;
  readonly featureName: string;
  readonly getMode: () => ViewportOutputMode;
  readonly getExposureAndPlanes: () => {
    readonly width: number;
    readonly height: number;
    readonly exposure: number;
    readonly near: number;
    readonly far: number;
  };
  readonly standaloneNeutralAe?:
    | {
        readonly slot: string;
        readonly buffer: BufferId;
      }
    | undefined;
}): Result<void, KernelError> {
  const { builder, targets, outHandle, cvOwned, featureName, getMode, getExposureAndPlanes } = args;
  if (!targets.sceneDepth) return ok(undefined);
  const src = targets.currentColor ?? targets.sceneColor;
  const depthV = builder.view(targets.sceneDepth, { aspect: 'depth-only' });

  const resolveOptU32Tex = (
    slot: string,
    fmt: GPUTextureFormat,
    tag: string,
    fallbackId: TextureId,
  ): Result<KernelGraphTextureHandle, KernelError> => {
    const existing = targets.extras?.[slot];
    if (existing !== undefined) return ok(existing);
    return builder.importTexture(`${featureName}.${tag}`, { format: fmt }, () => fallbackId);
  };

  const hitH = resolveOptU32Tex('visibility-hit', 'rg32uint', 'dummy-vis-hit', cvOwned.dummyRg32u);
  if (!hitH.ok) return hitH;
  const maskH = resolveOptU32Tex('visibility-mask', 'r32uint', 'dummy-vis-mask', cvOwned.dummyU32);
  if (!maskH.ok) return maskH;
  const clVisH = resolveOptU32Tex(
    'cluster-lod-vis-id',
    'rgba32uint',
    'dummy-cluster-vis',
    cvOwned.dummyRgba32u,
  );
  if (!clVisH.ok) return clVisH;
  const routingH = resolveOptU32Tex(
    'geometry-routing-id',
    'rgba32uint',
    'dummy-routing-id',
    cvOwned.dummyRgba32u,
  );
  if (!routingH.ok) return routingH;

  let bgId = 0;
  const triangleGroups: BindingSetId[] = [];
  const batches = new Map<BufferId, ClusterLodBatchDispatchPlan>();
  const reads: KernelGraphTextureRef[] = [
    ...new Set<KernelGraphTextureRef>([
      src,
      depthV,
      hitH.value,
      maskH.value,
      clVisH.value,
      routingH.value,
    ]),
  ];
  const passRes = builder.addRasterPass('viewport-output-cluster-visibility', {
    when: () => isClusterOrVisibilityViewportMode(getMode()),
    reads,
    colorAttachments: [
      { target: outHandle, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare: (frame, res) => {
      triangleGroups.length = 0;
      const mIdx = clusterVisibilityModeIndex(getMode());
      if (mIdx < 0) {
        bgId = 0;
        return;
      }
      const fp = getExposureAndPlanes();
      const w = Math.max(1, frame.width || fp.width);
      const h = Math.max(1, frame.height || fp.height);
      cvOwned.uboU32[0] = mIdx >>> 0;
      cvOwned.uboU32[1] = w >>> 0;
      cvOwned.uboU32[2] = h >>> 0;
      cvOwned.uboU32[3] = 0;
      cvOwned.uboF32[4] = Math.max(1e-4, fp.exposure);
      cvOwned.uboF32[5] = fp.near;
      cvOwned.uboF32[6] = fp.far;
      cvOwned.uboU32[7] = 0;
      const bind = (metadata?: BufferId) => {
        const sl = res.writeUniform(cvOwned.uboBytes);
        const b = res.beginBindingSet();
        b.bindUniformSlice(0, sl.offset, sl.length);
        res.bindTexture(b, 1, src);
        res.bindTexture(b, 2, depthV);
        res.bindTexture(b, 3, hitH.value);
        res.bindTexture(b, 4, maskH.value);
        res.bindTexture(b, 5, clVisH.value);
        res.bindTexture(b, 6, routingH.value);
        if (metadata !== undefined) b.bindBuffer(7, metadata);
        return b.finish();
      };
      bgId = 0;
      const vb = frame.visibilityBufferPlan;
      const cl = frame.clusterLodMainPlan;
      if ((mIdx !== 0 && mIdx !== 3) || !vb?.active || !cl?.active) {
        bgId = bind();
        return;
      }
      cvOwned.triangleShader ??= cvOwned.createTriangleShader();
      if (cvOwned.triangleShader === undefined) {
        bgId = bind();
        return;
      }
      forEachClusterTriangleRange(vb, cl, batches, (firstHit, count, firstMeta, batch) => {
        cvOwned.uboU32[4] = firstHit;
        cvOwned.uboU32[5] = count;
        cvOwned.uboU32[6] = firstMeta;
        cvOwned.uboU32[7] = batch.debugTriStride;
        cvOwned.uboU32[8] = triangleGroups.length === 0 ? 0 : 1;
        triangleGroups.push(bind(batch.debugBufferForEmit));
      });
      if (triangleGroups.length === 0) bgId = bind();
    },
    encode: (pass) => {
      if (bgId !== 0) pass.drawFullscreen(cvOwned.shader, bgId as BindingSetId);
      if (cvOwned.triangleShader !== undefined) {
        for (const group of triangleGroups) pass.drawFullscreen(cvOwned.triangleShader, group);
      }
    },
  });
  if (!passRes.ok) return passRes;

  if (args.standaloneNeutralAe !== undefined) {
    const ae = args.standaloneNeutralAe;
    const neutralImp = builder.importBuffer(`${featureName}.cv-neutral-ae`, () => ae.buffer);
    if (!neutralImp.ok) return neutralImp;
    targets.setCurrentColor?.(outHandle);
    targets.setExtraBuffer?.(ae.slot, neutralImp.value as KernelGraphBufferHandle, () => ae.buffer);
  }
  return ok(undefined);
}
