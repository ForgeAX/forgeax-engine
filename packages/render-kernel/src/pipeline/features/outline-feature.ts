// Screen-space selection and JFA+1 distance-field outline feature for `KernelRenderGraph`.
// Consumes single-authority WGSL sources directly from `@forgeax/engine-shader`.
// - Lazily compiles all 4 `texture_depth_multisampled_2d` MSAA shaders only when the active
//   scene depth target actually has `sampleCount > 1` (preventing WebGL2 shader failures).
// - Respects `targets.hdrFormat` (`rgba16floatRenderable`) for distance-outline pre-grade HDR.
// - Aligns selection/editor outline onto the `standard-ldr-linear` seam reading
//   `resolvedDepth ?? sceneDepth`.

import {
  distanceOutlineFloodEntryPoint,
  OUTLINE_CLASSIFY_MSAA_WGSL,
  OUTLINE_CLASSIFY_WGSL,
  OUTLINE_COMPOSITE_PREMULTIPLIED_WGSL,
  OUTLINE_COMPOSITE_WGSL,
  OUTLINE_DEPTH_COPY_MSAA_WGSL,
  OUTLINE_DEPTH_COPY_WGSL,
  OUTLINE_DISTANCE_COMPOSITE_MSAA_WGSL,
  OUTLINE_DISTANCE_COMPOSITE_WGSL,
  OUTLINE_DISTANCE_FLOOD_WGSL,
  OUTLINE_DISTANCE_SEED_MSAA_WGSL,
  OUTLINE_DISTANCE_SEED_WGSL,
  OUTLINE_HORIZONTAL_WGSL,
  OUTLINE_SELECTION_WGSL,
} from '@forgeax/engine-shader';
import type { KernelStandardPipelineFrame } from '@forgeax/engine-shader/kernel-frame';
import { COLOR_DOMAIN_LINEAR_HDR, COLOR_DOMAIN_LINEAR_LDR } from '../../command-stream.js';
import type { KernelAssetApi } from '../../contract.js';
import { TEXTURE_FORMAT_RGBA8_UNORM } from '../../dynamic-texture.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type {
  KernelGraphTextureHandle,
  KernelGraphTextureViewHandle,
  KernelPipelineTargets,
  KernelRenderFeature,
  KernelRenderFeatureStage,
  KernelRenderGraphBuilderLike,
} from '../../graph/types.js';
import type {
  BindingSetId,
  BufferId,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from '../../handles.js';

export const FEATURE_OUTLINE = 'kernel.outline';

const GPU_TEX_TEXTURE_BINDING = 0x04;
const GPU_TEX_COPY_DST = 0x02;

export interface OutlineKernelDrawItem {
  readonly vertexBuf: BufferId;
  readonly vertexCount: number;
  readonly indexBuf: BufferId | undefined;
  readonly indexCount: number;
  readonly isUint32: boolean;
  readonly model: Float32Array;
  readonly alpha: number;
  readonly alphaCutoff: number;
  readonly baseColorTex: TextureId | undefined;
}

export interface OutlineKernelFrameInput {
  readonly distanceField: boolean;
  readonly firstStep: number;
  readonly premultipliedScene?: boolean | undefined;
  readonly paramsBytes: Uint8Array;
  readonly draws: readonly OutlineKernelDrawItem[];
  readonly focusDraws?: readonly OutlineKernelDrawItem[] | undefined;
  readonly accentDraws?: readonly OutlineKernelDrawItem[] | undefined;
  readonly largeDraws?: readonly OutlineKernelDrawItem[] | undefined;
}

export interface OutlineKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  /** Updates per-frame outline state; returns true if graph topology changed. */
  update(input: OutlineKernelFrameInput | undefined): boolean;
  isActive(): boolean;
  dispose(): void;
}

const SELECTION_VERTEX_LAYOUTS: readonly GPUVertexBufferLayout[] = [
  {
    arrayStride: 20,
    stepMode: 'vertex',
    attributes: [
      { shaderLocation: 0, offset: 0, format: 'float32x3' },
      { shaderLocation: 1, offset: 12, format: 'float32x2' },
    ],
  },
];

export interface OutlineKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  /** Whether backend supports `texture_depth_multisampled_2d` (false on WebGL2). */
  readonly supportsMsaaDepth?: boolean | undefined;
  /** HDR color format for distance-outline pre-grade pass (`rgba16float` when renderable). */
  readonly hdrFormat?: GPUTextureFormat | undefined;
  /** Linear-LDR seam format for selection/editor outline (`standard-ldr-linear`). */
  readonly linearLdrFormat?: GPUTextureFormat | undefined;
  /** Whether `rgba16float` color attachments are renderable on this device (default `true`). */
  readonly rgba16floatRenderable?: boolean | undefined;
  readonly enabled?: boolean | undefined;
}

interface OutlineShaderRegistry {
  getOrCreate(
    key: string,
    desc: Parameters<KernelAssetApi['registerShaderProgram']>[0],
  ): Result<ShaderProgramId, KernelError>;
  dispose(): void;
}

function createOutlineShaderRegistry(assets: KernelAssetApi): OutlineShaderRegistry {
  const byKey = new Map<string, ShaderProgramId>();
  return {
    getOrCreate(key, desc) {
      const cached = byKey.get(key);
      if (cached !== undefined) return ok(cached);
      const res = assets.registerShaderProgram(desc);
      if (!res.ok) return res;
      byKey.set(key, res.value);
      return res;
    },
    dispose() {
      for (const sid of byKey.values()) {
        assets.destroyShaderProgram(sid);
      }
      byKey.clear();
    },
  };
}

function resolveOutlineDepthSelection(
  targets: KernelPipelineTargets,
  allowMsaaDepth: boolean,
): {
  readonly sceneDepthTarget: KernelGraphTextureHandle | undefined;
  readonly isMsaaDepth: boolean;
} {
  const resolved1x =
    targets.resolvedDepth ?? targets.extras?.resolvedDepth ?? targets.extras?.['opaque-depth'];
  const sceneDepthTarget = resolved1x ?? targets.sceneDepth;
  if (sceneDepthTarget === undefined) {
    return { sceneDepthTarget: undefined, isMsaaDepth: false };
  }
  const explicitSampleCount = (sceneDepthTarget as { readonly sampleCount?: number }).sampleCount;
  const depthSampleCount: 1 | 4 =
    typeof explicitSampleCount === 'number'
      ? explicitSampleCount > 1
        ? 4
        : 1
      : resolved1x !== undefined
        ? 1
        : targets.extras?.['msaa-center-only'] !== undefined
          ? 1
          : targets.extras?.msaaColor !== undefined
            ? 4
            : 1;
  return {
    sceneDepthTarget,
    isMsaaDepth: allowMsaaDepth && depthSampleCount > 1,
  };
}

function resolveOutlineHdrFormat(
  targets: KernelPipelineTargets,
  options: OutlineKernelFeatureOptions,
): {
  readonly hdrFormat: GPUTextureFormat;
  readonly workFormat: GPUTextureFormat;
} {
  const targetsWithHdr = targets as KernelPipelineTargets & {
    readonly hdrFormat?: GPUTextureFormat | undefined;
  };
  const floatRenderable = options.rgba16floatRenderable !== false;
  const defaultHdr: GPUTextureFormat = floatRenderable ? 'rgba16float' : 'rgba8unorm';
  const hdrFormat = targetsWithHdr.hdrFormat ?? options.hdrFormat ?? defaultHdr;
  const workFormat: GPUTextureFormat = floatRenderable ? 'rgba16float' : hdrFormat;
  return { hdrFormat, workFormat };
}

function resolveOutlineSelectionSizeDesc(
  targets: KernelPipelineTargets,
  msaa: boolean,
): { readonly width?: number; readonly height?: number; readonly scale?: number } {
  if (!msaa) return {};
  if (targets.sceneExtent !== undefined) {
    return {
      width: Math.max(1, targets.sceneExtent.width | 0),
      height: Math.max(1, targets.sceneExtent.height | 0),
    };
  }
  if (targets.sceneScale !== undefined && targets.sceneScale < 0.999) {
    return { scale: Math.max(0.5, Math.min(1, targets.sceneScale)) };
  }
  return {};
}

function addOutlineSelectionRasterPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  passName: string,
  coverageTex: KernelGraphTextureHandle,
  depthTex: KernelGraphTextureHandle,
  shaderId: ShaderProgramId,
  whiteTexId: TextureId,
  linearSamplerId: SamplerId,
  getDraws: () => readonly OutlineKernelDrawItem[],
): Result<void, KernelError> {
  const drawBindings: BindingSetId[] = [];
  const uFloats = new Float32Array(36);
  const uBytes = new Uint8Array(uFloats.buffer);
  return builder.addRasterPass(passName, {
    colorAttachments: [
      { target: coverageTex, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    depthAttachment: {
      target: depthTex,
      loadOp: 'clear',
      storeOp: 'store',
      clearDepth: 0.0,
    },
    prepare(frame, res) {
      drawBindings.length = 0;
      const draws = getDraws();
      uFloats.set(frame.camera.viewProj, 0);
      for (const d of draws) {
        uFloats.set(d.model, 16);
        uFloats[32] = d.alpha;
        uFloats[33] = d.alphaCutoff;
        uFloats[34] = d.baseColorTex !== undefined ? 1 : 0;
        uFloats[35] = 0;
        const slice = res.writeUniform(uBytes);
        const b = res.beginBindingSet();
        b.bindUniformSlice(0, slice.offset, slice.length);
        b.bindTexture(1, d.baseColorTex ?? whiteTexId);
        b.bindSampler(2, linearSamplerId);
        drawBindings.push(b.finish());
      }
    },
    encode(pass) {
      const draws = getDraws();
      if (draws.length === 0) return;
      pass.setShaderPipeline(shaderId, 0, 2, 0);
      for (let i = 0; i < draws.length; i += 1) {
        const d = draws[i];
        const bgId = drawBindings[i];
        if (d === undefined || bgId === undefined) continue;
        pass.setBindGroup(0, bgId);
        pass.setVertexBuffer(0 | 0x8000_0000, d.vertexBuf, 0);
        if (d.indexBuf !== undefined && d.indexCount > 0) {
          pass.setIndexBuffer(d.indexBuf, d.isUint32, 0, true);
          pass.drawIndexed(d.indexCount, 1, 0, 0, 0);
        } else if (d.vertexCount > 0) {
          pass.draw(d.vertexCount, 1, 0, 0);
        }
      }
    },
  });
}

function addOutlineDepthCopyPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  passName: string,
  packedName: string,
  packedFormat: GPUTextureFormat,
  sizeDesc: { readonly width?: number; readonly height?: number; readonly scale?: number },
  depthTex: KernelGraphTextureHandle,
  shaderId: ShaderProgramId,
): Result<KernelGraphTextureHandle, KernelError> {
  const packedRes = builder.createTexture(packedName, { format: packedFormat, ...sizeDesc });
  if (!packedRes.ok) return packedRes;
  let copyBg = 0 as BindingSetId;
  const copyPass = builder.addRasterPass(passName, {
    reads: [depthTex],
    colorAttachments: [
      { target: packedRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    prepare(_frame, res) {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, depthTex);
      copyBg = b.finish();
    },
    encode(pass) {
      pass.drawFullscreen(shaderId, copyBg);
    },
  });
  if (!copyPass.ok) return copyPass;
  return ok(packedRes.value);
}

interface OutlineInstallContext {
  readonly shaders: OutlineShaderRegistry;
  readonly whiteTexId: TextureId;
  readonly linearSamplerId: SamplerId;
  readonly allowMsaaDepth: boolean;
  readonly options: OutlineKernelFeatureOptions;
  readonly getInput: () => OutlineKernelFrameInput | undefined;
}

function getSelectionShader(
  shaders: OutlineShaderRegistry,
  colorFormat: GPUTextureFormat,
  sampleCount: 1 | 4,
): Result<ShaderProgramId, KernelError> {
  return shaders.getOrCreate(`selection:${sampleCount}x:${colorFormat}`, {
    code: OUTLINE_SELECTION_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    vertexBufferLayouts: SELECTION_VERTEX_LAYOUTS,
    colorFormats: [colorFormat],
    depthStencil: {
      format: 'depth32float',
      depthWriteEnabled: true,
      depthCompare: 'greater-equal',
    },
    sampleCount,
    cullMode: 'none',
    primitiveTopology: 'triangle-list',
    label: `kernel.outline.selection.${sampleCount}x`,
  });
}

function getDepthCopyShader(
  shaders: OutlineShaderRegistry,
  msaa: boolean,
  colorFormat: GPUTextureFormat,
): Result<ShaderProgramId, KernelError> {
  return shaders.getOrCreate(`depth-copy:${msaa ? '4x' : '1x'}:${colorFormat}`, {
    code: msaa ? OUTLINE_DEPTH_COPY_MSAA_WGSL : OUTLINE_DEPTH_COPY_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [colorFormat],
    label: `kernel.outline.depth-copy.${msaa ? '4x' : '1x'}`,
  });
}

function addOutlineDistanceChannelPasses(
  ctx: OutlineInstallContext,
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  workFormat: GPUTextureFormat,
  channelGetters: readonly (() => readonly OutlineKernelDrawItem[])[],
): Result<readonly KernelGraphTextureHandle[], KernelError> {
  const selRes = getSelectionShader(ctx.shaders, workFormat, 1);
  if (!selRes.ok) return selRes;
  const copyRes = getDepthCopyShader(ctx.shaders, false, workFormat);
  if (!copyRes.ok) return copyRes;

  const packedChannels: KernelGraphTextureHandle[] = [];
  for (let i = 0; i < 4; i += 1) {
    const covRes = builder.createTexture(`outline-distance-coverage-${i}`, { format: workFormat });
    if (!covRes.ok) return covRes;
    const depthRes = builder.createTexture(`outline-distance-depth-${i}`, {
      format: 'depth32float',
    });
    if (!depthRes.ok) return depthRes;
    const getter = channelGetters[i] ?? (() => []);
    const selPass = addOutlineSelectionRasterPass(
      builder,
      `outline-distance-selection-${i}`,
      covRes.value,
      depthRes.value,
      selRes.value,
      ctx.whiteTexId,
      ctx.linearSamplerId,
      getter,
    );
    if (!selPass.ok) return selPass;

    const packedRes = addOutlineDepthCopyPass(
      builder,
      `outline-distance-depth-copy-${i}`,
      `outline-distance-packed-${i}`,
      workFormat,
      {},
      depthRes.value,
      copyRes.value,
    );
    if (!packedRes.ok) return packedRes;
    packedChannels.push(packedRes.value);
  }
  return ok(packedChannels);
}

function addOutlineDistanceFloodPasses(
  ctx: OutlineInstallContext,
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  initialSeeds: KernelGraphTextureHandle,
  workFormat: GPUTextureFormat,
  firstStep: number,
  defaultDistParams: Uint8Array,
): Result<KernelGraphTextureHandle, KernelError> {
  // JFA+1 rounds: firstStep, firstStep/2, ..., 2, 1, 1
  const steps: number[] = [];
  for (let s = Math.max(1, firstStep); s >= 1; s = s === 1 ? 0 : s >> 1) {
    steps.push(s);
  }
  steps.push(1);

  let currentSeeds = initialSeeds;
  for (let round = 0; round < steps.length; round += 1) {
    const step = steps[round] ?? 1;
    const entry = distanceOutlineFloodEntryPoint(step);
    const shRes = ctx.shaders.getOrCreate(`dist-flood:${entry}:${workFormat}`, {
      code: OUTLINE_DISTANCE_FLOOD_WGSL,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: entry,
      layoutFamilyId: 0,
      colorFormats: [workFormat],
      label: `kernel.outline.distance.flood.${entry}`,
    });
    if (!shRes.ok) return shRes;
    const floodOutRes = builder.createTexture(`outline-distance-flood-${round}`, {
      format: workFormat,
    });
    if (!floodOutRes.ok) return floodOutRes;
    const srcSeeds = currentSeeds;
    const shaderId = shRes.value;
    let floodBg = 0 as BindingSetId;
    const floodPass = builder.addRasterPass(`outline-distance-flood-${round}`, {
      reads: [srcSeeds],
      colorAttachments: [
        {
          target: floodOutRes.value,
          loadOp: 'clear',
          storeOp: 'store',
          clearColor: [0, 0, 0, 0],
        },
      ],
      prepare(_frame, res) {
        const u = res.writeUniform(ctx.getInput()?.paramsBytes ?? defaultDistParams);
        const b = res.beginBindingSet();
        res.bindTexture(b, 0, srcSeeds);
        b.bindUniformSlice(1, u.offset, u.length);
        floodBg = b.finish();
      },
      encode(pass) {
        pass.drawFullscreen(shaderId, floodBg);
      },
    });
    if (!floodPass.ok) return floodPass;
    currentSeeds = floodOutRes.value;
  }
  return ok(currentSeeds);
}

interface StandardOutlineShaders {
  readonly selection: ShaderProgramId;
  readonly depthCopy: ShaderProgramId;
  readonly classify: ShaderProgramId;
  readonly horizontal: ShaderProgramId;
  readonly composite: ShaderProgramId;
  readonly compositePremul: ShaderProgramId;
}

function ensureStandardOutlineShaders(
  shaders: OutlineShaderRegistry,
  isMsaaDepth: boolean,
  covFormat: GPUTextureFormat,
  packedFormat: GPUTextureFormat,
  workFormat: GPUTextureFormat,
  seamFormat: GPUTextureFormat,
): Result<StandardOutlineShaders, KernelError> {
  const sampleCount: 1 | 4 = isMsaaDepth ? 4 : 1;
  const tag = isMsaaDepth ? '4x' : '1x';
  const selRes = getSelectionShader(shaders, covFormat, sampleCount);
  if (!selRes.ok) return selRes;
  const copyRes = getDepthCopyShader(shaders, isMsaaDepth, packedFormat);
  if (!copyRes.ok) return copyRes;
  const classifyRes = shaders.getOrCreate(`classify:${tag}:${workFormat}`, {
    code: isMsaaDepth ? OUTLINE_CLASSIFY_MSAA_WGSL : OUTLINE_CLASSIFY_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [workFormat],
    label: `kernel.outline.classify.${tag}`,
  });
  if (!classifyRes.ok) return classifyRes;
  const horizRes = shaders.getOrCreate(`horizontal:${workFormat}`, {
    code: OUTLINE_HORIZONTAL_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [workFormat],
    label: 'kernel.outline.horizontal',
  });
  if (!horizRes.ok) return horizRes;
  const compRes = shaders.getOrCreate(`composite:${seamFormat}`, {
    code: OUTLINE_COMPOSITE_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [seamFormat],
    label: 'kernel.outline.composite',
  });
  if (!compRes.ok) return compRes;
  const compPremulRes = shaders.getOrCreate(`composite-premul:${seamFormat}`, {
    code: OUTLINE_COMPOSITE_PREMULTIPLIED_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [seamFormat],
    label: 'kernel.outline.composite.premultiplied',
  });
  if (!compPremulRes.ok) return compPremulRes;
  return ok({
    selection: selRes.value,
    depthCopy: copyRes.value,
    classify: classifyRes.value,
    horizontal: horizRes.value,
    composite: compRes.value,
    compositePremul: compPremulRes.value,
  });
}

function addStandardOutlinePostPasses(
  ctx: OutlineInstallContext,
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  shaders: StandardOutlineShaders,
  inputColor: KernelGraphTextureHandle,
  packedDepth: KernelGraphTextureHandle,
  sceneDepthRead: KernelGraphTextureHandle | KernelGraphTextureViewHandle,
  workFormat: GPUTextureFormat,
  seamFormat: GPUTextureFormat,
): Result<KernelGraphTextureHandle, KernelError> {
  const maskRes = builder.createTexture('outline-mask', { format: workFormat });
  if (!maskRes.ok) return maskRes;
  let classifyBg = 0 as BindingSetId;
  const classifyPass = builder.addRasterPass('outline-classify', {
    reads: [packedDepth, sceneDepthRead],
    colorAttachments: [
      { target: maskRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    prepare(_frame, res) {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, packedDepth);
      res.bindTexture(b, 1, sceneDepthRead);
      classifyBg = b.finish();
    },
    encode(pass) {
      pass.drawFullscreen(shaders.classify, classifyBg);
    },
  });
  if (!classifyPass.ok) return classifyPass;

  const expandedRes = builder.createTexture('outline-expanded', { format: workFormat });
  if (!expandedRes.ok) return expandedRes;
  const defaultParams = new Uint8Array(32);
  let horizBg = 0 as BindingSetId;
  const horizPass = builder.addRasterPass('outline-horizontal', {
    reads: [maskRes.value],
    colorAttachments: [
      { target: expandedRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    prepare(_frame, res) {
      const u = res.writeUniform(ctx.getInput()?.paramsBytes ?? defaultParams);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, maskRes.value);
      b.bindUniformSlice(1, u.offset, u.length);
      horizBg = b.finish();
    },
    encode(pass) {
      pass.drawFullscreen(shaders.horizontal, horizBg);
    },
  });
  if (!horizPass.ok) return horizPass;

  const outRes = builder.createTexture('outline-color', {
    format: seamFormat,
    colorDomain:
      ctx.getInput()?.premultipliedScene === true
        ? COLOR_DOMAIN_LINEAR_HDR
        : COLOR_DOMAIN_LINEAR_LDR,
  });
  if (!outRes.ok) return outRes;
  let compBg = 0 as BindingSetId;
  const compPass = builder.addRasterPass('outline-composite', {
    reads: [inputColor, maskRes.value, expandedRes.value],
    colorAttachments: [
      { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    prepare(_frame, res) {
      const u = res.writeUniform(ctx.getInput()?.paramsBytes ?? defaultParams);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, inputColor);
      b.bindUniformSlice(1, u.offset, u.length);
      res.bindTexture(b, 2, maskRes.value);
      res.bindTexture(b, 3, expandedRes.value);
      compBg = b.finish();
    },
    encode(pass) {
      const sh =
        ctx.getInput()?.premultipliedScene === true ? shaders.compositePremul : shaders.composite;
      pass.drawFullscreen(sh, compBg);
    },
  });
  if (!compPass.ok) return compPass;
  return ok(outRes.value);
}

function installStandardOutline(
  ctx: OutlineInstallContext,
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: KernelPipelineTargets,
): Result<void, KernelError> {
  const inputColor =
    targets.currentColor ?? targets.extras?.['standard-ldr-linear'] ?? targets.sceneColor;
  const { workFormat } = resolveOutlineHdrFormat(targets, ctx.options);
  const seamFormat: GPUTextureFormat =
    ctx.options.linearLdrFormat ?? inputColor.format ?? workFormat;

  const { sceneDepthTarget, isMsaaDepth } = resolveOutlineDepthSelection(
    targets,
    ctx.allowMsaaDepth,
  );
  const sampleCount: 1 | 4 = isMsaaDepth ? 4 : 1;
  const covFormat: GPUTextureFormat = isMsaaDepth ? 'r8unorm' : workFormat;
  const packedFormat: GPUTextureFormat = isMsaaDepth ? 'rgba32float' : workFormat;
  const sizeDesc = resolveOutlineSelectionSizeDesc(targets, isMsaaDepth);

  const shadersRes = ensureStandardOutlineShaders(
    ctx.shaders,
    isMsaaDepth,
    covFormat,
    packedFormat,
    workFormat,
    seamFormat,
  );
  if (!shadersRes.ok) return shadersRes;

  const covRes = builder.createTexture('outline-coverage', {
    format: covFormat,
    sampleCount,
    ...sizeDesc,
  });
  if (!covRes.ok) return covRes;
  const depthRes = builder.createTexture('outline-depth', {
    format: 'depth32float',
    sampleCount,
    ...sizeDesc,
  });
  if (!depthRes.ok) return depthRes;

  const selPass = addOutlineSelectionRasterPass(
    builder,
    'outline-selection',
    covRes.value,
    depthRes.value,
    shadersRes.value.selection,
    ctx.whiteTexId,
    ctx.linearSamplerId,
    () => ctx.getInput()?.draws ?? [],
  );
  if (!selPass.ok) return selPass;

  const packedRes = addOutlineDepthCopyPass(
    builder,
    'outline-depth-copy',
    'outline-selected-depth',
    packedFormat,
    sizeDesc,
    depthRes.value,
    shadersRes.value.depthCopy,
  );
  if (!packedRes.ok) return packedRes;

  const sceneDepthRead: KernelGraphTextureHandle | KernelGraphTextureViewHandle =
    sceneDepthTarget !== undefined
      ? builder.view(sceneDepthTarget, { aspect: 'depth-only' })
      : depthRes.value;
  const outRes = addStandardOutlinePostPasses(
    ctx,
    builder,
    shadersRes.value,
    inputColor,
    packedRes.value,
    sceneDepthRead,
    workFormat,
    seamFormat,
  );
  if (!outRes.ok) return outRes;

  targets.setCurrentColor?.(outRes.value);
  return ok(undefined);
}

function installDistanceOutline(
  ctx: OutlineInstallContext,
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: KernelPipelineTargets,
  firstStep: number,
): Result<void, KernelError> {
  const inputColor = targets.currentColor ?? targets.sceneColor;
  const { hdrFormat, workFormat } = resolveOutlineHdrFormat(targets, ctx.options);
  const { sceneDepthTarget, isMsaaDepth } = resolveOutlineDepthSelection(
    targets,
    ctx.allowMsaaDepth,
  );
  const defaultDistParams = new Uint8Array(672);

  const distSeedRes = ctx.shaders.getOrCreate(
    `dist-seed:${isMsaaDepth ? '4x' : '1x'}:${workFormat}`,
    {
      code: isMsaaDepth ? OUTLINE_DISTANCE_SEED_MSAA_WGSL : OUTLINE_DISTANCE_SEED_WGSL,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [workFormat],
      label: `kernel.outline.distance.seed.${isMsaaDepth ? '4x' : '1x'}`,
    },
  );
  if (!distSeedRes.ok) return distSeedRes;

  const distCompRes = ctx.shaders.getOrCreate(
    `dist-composite:${isMsaaDepth ? '4x' : '1x'}:${hdrFormat}`,
    {
      code: isMsaaDepth ? OUTLINE_DISTANCE_COMPOSITE_MSAA_WGSL : OUTLINE_DISTANCE_COMPOSITE_WGSL,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [hdrFormat],
      label: `kernel.outline.distance.composite.${isMsaaDepth ? '4x' : '1x'}`,
    },
  );
  if (!distCompRes.ok) return distCompRes;

  const channelGetters: readonly (() => readonly OutlineKernelDrawItem[])[] = [
    () => ctx.getInput()?.draws ?? [],
    () => ctx.getInput()?.focusDraws ?? [],
    () => ctx.getInput()?.accentDraws ?? [],
    () => ctx.getInput()?.largeDraws ?? [],
  ];
  const channelsRes = addOutlineDistanceChannelPasses(ctx, builder, workFormat, channelGetters);
  if (!channelsRes.ok) return channelsRes;
  const packedChannels = channelsRes.value;

  const baseCh = packedChannels[0] as KernelGraphTextureHandle;
  const focusCh = packedChannels[1] as KernelGraphTextureHandle;
  const accentCh = packedChannels[2] as KernelGraphTextureHandle;
  const largeCh = packedChannels[3] as KernelGraphTextureHandle;
  const sceneDepthRead: KernelGraphTextureHandle | KernelGraphTextureViewHandle =
    sceneDepthTarget !== undefined
      ? builder.view(sceneDepthTarget, { aspect: 'depth-only' })
      : baseCh;

  const seedRes = builder.createTexture('outline-distance-seed', { format: workFormat });
  if (!seedRes.ok) return seedRes;
  let seedBg = 0 as BindingSetId;
  const seedPass = builder.addRasterPass('outline-distance-seed', {
    reads: [baseCh, sceneDepthRead, focusCh, accentCh, largeCh],
    colorAttachments: [
      { target: seedRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    prepare(_frame, res) {
      const u = res.writeUniform(ctx.getInput()?.paramsBytes ?? defaultDistParams);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, baseCh);
      b.bindUniformSlice(1, u.offset, u.length);
      res.bindTexture(b, 2, sceneDepthRead);
      res.bindTexture(b, 3, focusCh);
      res.bindTexture(b, 4, accentCh);
      res.bindTexture(b, 5, largeCh);
      seedBg = b.finish();
    },
    encode(pass) {
      pass.drawFullscreen(distSeedRes.value, seedBg);
    },
  });
  if (!seedPass.ok) return seedPass;

  const floodRes = addOutlineDistanceFloodPasses(
    ctx,
    builder,
    seedRes.value,
    workFormat,
    firstStep,
    defaultDistParams,
  );
  if (!floodRes.ok) return floodRes;

  const outRes = builder.createTexture('outline-distance-color', {
    format: hdrFormat,
    colorDomain: COLOR_DOMAIN_LINEAR_HDR,
  });
  if (!outRes.ok) return outRes;
  const finalSeeds = floodRes.value;
  let compBg = 0 as BindingSetId;
  const compPass = builder.addRasterPass('outline-distance-composite', {
    reads: [inputColor, sceneDepthRead, finalSeeds],
    colorAttachments: [
      { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    prepare(_frame, res) {
      const u = res.writeUniform(ctx.getInput()?.paramsBytes ?? defaultDistParams);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, inputColor);
      b.bindUniformSlice(1, u.offset, u.length);
      res.bindTexture(b, 2, sceneDepthRead);
      res.bindTexture(b, 3, finalSeeds);
      compBg = b.finish();
    },
    encode(pass) {
      pass.drawFullscreen(distCompRes.value, compBg);
    },
  });
  if (!compPass.ok) return compPass;

  targets.setCurrentColor?.(outRes.value);
  return ok(undefined);
}

export function createOutlineKernelFeature(
  assets: KernelAssetApi,
  options: OutlineKernelFeatureOptions = {},
): Result<OutlineKernelFeatureHandle, KernelError> {
  const allowMsaaDepth = options.supportsMsaaDepth !== false;
  const shaders = createOutlineShaderRegistry(assets);

  const whiteTexRes = assets.createTexture(
    {
      width: 1,
      height: 1,
      format: TEXTURE_FORMAT_RGBA8_UNORM,
      usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_COPY_DST,
      label: 'kernel.outline.white-1x1',
    },
    new Uint8Array([255, 255, 255, 255]),
  );
  if (!whiteTexRes.ok) {
    shaders.dispose();
    return whiteTexRes;
  }
  const whiteTexId: TextureId = whiteTexRes.value;

  const samplerRes = assets.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    label: 'kernel.outline.linear-sampler',
  });
  if (!samplerRes.ok) {
    assets.destroyTexture(whiteTexId);
    shaders.dispose();
    return samplerRes;
  }
  const linearSamplerId: SamplerId = samplerRes.value;

  let currentInput: OutlineKernelFrameInput | undefined;
  let installedMode: 'off' | 'standard' | 'distance' = 'off';
  let installedFirstStep = 0;

  const ctx: OutlineInstallContext = {
    shaders,
    whiteTexId,
    linearSamplerId,
    allowMsaaDepth,
    options,
    getInput: () => currentInput,
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: options.name ?? FEATURE_OUTLINE,
    get stage(): KernelRenderFeatureStage {
      if (options.stage !== undefined) return options.stage;
      // Non-distance outline composites on the linear-LDR seam; distance outline runs in HDR after motion blur & camera post.
      return installedMode === 'standard' ? 'post' : 'after-motion-blur';
    },
    after: [
      'kernel.gtao',
      'kernel.ssgi',
      'kernel.taa',
      'kernel.temporalUpscaler',
      'kernel.camera-post-effects',
      'kernel.auto-exposure',
    ],
    before: ['kernel.smaa', 'kernel.editor-assistance'],
    ...(options.enabled === undefined ? {} : { enabled: options.enabled }),
    install(builder, targets) {
      if (installedMode === 'off') return ok(undefined);
      if (installedMode === 'distance') {
        return installDistanceOutline(ctx, builder, targets, installedFirstStep);
      }
      return installStandardOutline(ctx, builder, targets);
    },
  };

  let disposed = false;
  return ok({
    feature,
    update(input: OutlineKernelFrameInput | undefined): boolean {
      currentInput = input;
      const nextMode: 'off' | 'standard' | 'distance' =
        input === undefined || input.draws.length === 0
          ? 'off'
          : input.distanceField
            ? 'distance'
            : 'standard';
      const nextStep = nextMode === 'distance' ? Math.max(1, input?.firstStep ?? 1) : 0;
      const changed = nextMode !== installedMode || nextStep !== installedFirstStep;
      installedMode = nextMode;
      installedFirstStep = nextStep;
      return changed;
    },
    isActive(): boolean {
      return installedMode !== 'off';
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      shaders.dispose();
      assets.destroyTexture(whiteTexId);
      assets.destroySampler(linearSamplerId);
      currentInput = undefined;
      installedMode = 'off';
      installedFirstStep = 0;
    },
  });
}
