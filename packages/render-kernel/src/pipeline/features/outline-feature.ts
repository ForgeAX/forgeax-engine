// Screen-space selection and JFA+1 distance-field outline feature for `KernelRenderGraph`.
// Consumes single-authority WGSL sources directly from `@forgeax/engine-shader`.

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
import type { KernelAssetApi } from '../../contract.js';
import { TEXTURE_FORMAT_RGBA8_UNORM } from '../../dynamic-texture.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type {
  KernelGraphTextureHandle,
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
import type { KernelStandardPipelineFrame } from '../types.js';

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

export function createOutlineKernelFeature(
  assets: KernelAssetApi,
): Result<OutlineKernelFeatureHandle, KernelError> {
  const registeredShaders: ShaderProgramId[] = [];
  const register = (desc: Parameters<KernelAssetApi['registerShaderProgram']>[0]) => {
    const res = assets.registerShaderProgram(desc);
    if (res.ok) registeredShaders.push(res.value);
    return res;
  };

  const sel1x = register({
    code: OUTLINE_SELECTION_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    vertexBufferLayouts: SELECTION_VERTEX_LAYOUTS,
    colorFormats: ['rgba16float'],
    depthStencil: {
      format: 'depth32float',
      depthWriteEnabled: true,
      depthCompare: 'greater-equal',
    },
    sampleCount: 1,
    cullMode: 'none',
    primitiveTopology: 'triangle-list',
    label: 'kernel.outline.selection.1x',
  });
  if (!sel1x.ok) return sel1x;

  const sel4x = register({
    code: OUTLINE_SELECTION_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    vertexBufferLayouts: SELECTION_VERTEX_LAYOUTS,
    colorFormats: ['r8unorm'],
    depthStencil: {
      format: 'depth32float',
      depthWriteEnabled: true,
      depthCompare: 'greater-equal',
    },
    sampleCount: 4,
    cullMode: 'none',
    primitiveTopology: 'triangle-list',
    label: 'kernel.outline.selection.4x',
  });
  if (!sel4x.ok) return sel4x;

  const depthCopy1x = register({
    code: OUTLINE_DEPTH_COPY_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: ['rgba16float'],
    label: 'kernel.outline.depth-copy.1x',
  });
  if (!depthCopy1x.ok) return depthCopy1x;

  const depthCopy4x = register({
    code: OUTLINE_DEPTH_COPY_MSAA_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: ['rgba32float'],
    label: 'kernel.outline.depth-copy.4x',
  });
  if (!depthCopy4x.ok) return depthCopy4x;

  const classify1x = register({
    code: OUTLINE_CLASSIFY_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: ['rgba16float'],
    label: 'kernel.outline.classify.1x',
  });
  if (!classify1x.ok) return classify1x;

  const classify4x = register({
    code: OUTLINE_CLASSIFY_MSAA_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: ['rgba16float'],
    label: 'kernel.outline.classify.4x',
  });
  if (!classify4x.ok) return classify4x;

  const horizontalShader = register({
    code: OUTLINE_HORIZONTAL_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: ['rgba16float'],
    label: 'kernel.outline.horizontal',
  });
  if (!horizontalShader.ok) return horizontalShader;

  const compositeShader = register({
    code: OUTLINE_COMPOSITE_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: ['rgba16float'],
    label: 'kernel.outline.composite',
  });
  if (!compositeShader.ok) return compositeShader;

  const compositePremulShader = register({
    code: OUTLINE_COMPOSITE_PREMULTIPLIED_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: ['rgba16float'],
    label: 'kernel.outline.composite.premultiplied',
  });
  if (!compositePremulShader.ok) return compositePremulShader;

  const distSeed1x = register({
    code: OUTLINE_DISTANCE_SEED_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: ['rgba16float'],
    label: 'kernel.outline.distance.seed.1x',
  });
  if (!distSeed1x.ok) return distSeed1x;

  const distSeed4x = register({
    code: OUTLINE_DISTANCE_SEED_MSAA_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: ['rgba16float'],
    label: 'kernel.outline.distance.seed.4x',
  });
  if (!distSeed4x.ok) return distSeed4x;

  const distComposite1x = register({
    code: OUTLINE_DISTANCE_COMPOSITE_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: ['rgba16float'],
    label: 'kernel.outline.distance.composite.1x',
  });
  if (!distComposite1x.ok) return distComposite1x;

  const distComposite4x = register({
    code: OUTLINE_DISTANCE_COMPOSITE_MSAA_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: ['rgba16float'],
    label: 'kernel.outline.distance.composite.4x',
  });
  if (!distComposite4x.ok) return distComposite4x;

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
  if (!whiteTexRes.ok) return whiteTexRes;
  const whiteTexId: TextureId = whiteTexRes.value;

  const samplerRes = assets.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    label: 'kernel.outline.linear-sampler',
  });
  if (!samplerRes.ok) return samplerRes;
  const linearSamplerId: SamplerId = samplerRes.value;

  const floodShaders = new Map<number, ShaderProgramId>();
  const getFloodShader = (step: number): Result<ShaderProgramId, KernelError> => {
    const existing = floodShaders.get(step);
    if (existing !== undefined) return ok(existing);
    const entry = distanceOutlineFloodEntryPoint(step);
    const res = register({
      code: OUTLINE_DISTANCE_FLOOD_WGSL,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: entry,
      layoutFamilyId: 0,
      colorFormats: ['rgba16float'],
      label: `kernel.outline.distance.flood.${entry}`,
    });
    if (!res.ok) return res;
    floodShaders.set(step, res.value);
    return res;
  };

  let currentInput: OutlineKernelFrameInput | undefined;
  let installedMode: 'off' | 'standard' | 'distance' = 'off';
  let installedFirstStep = 0;

  const addSelectionRasterPass = (
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    passName: string,
    coverageTex: KernelGraphTextureHandle,
    depthTex: KernelGraphTextureHandle,
    sampleCount: 1 | 4,
    getDraws: () => readonly OutlineKernelDrawItem[],
  ): Result<void, KernelError> => {
    const drawBindings: BindingSetId[] = [];
    const uFloats = new Float32Array(36);
    const uBytes = new Uint8Array(uFloats.buffer);
    const shaderId = sampleCount === 4 ? sel4x.value : sel1x.value;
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
  };

  const installStandardOutline = (
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    targets: KernelPipelineTargets,
  ): Result<void, KernelError> => {
    const inputColor = targets.currentColor ?? targets.sceneColor;
    const msaa = targets.extras?.msaaColor !== undefined;
    const sampleCount: 1 | 4 = msaa ? 4 : 1;
    const covRes = builder.createTexture('outline-coverage', {
      format: msaa ? 'r8unorm' : 'rgba16float',
      sampleCount,
    });
    if (!covRes.ok) return covRes;
    const depthRes = builder.createTexture('outline-depth', {
      format: 'depth32float',
      sampleCount,
    });
    if (!depthRes.ok) return depthRes;

    const selPass = addSelectionRasterPass(
      builder,
      'outline-selection',
      covRes.value,
      depthRes.value,
      sampleCount,
      () => currentInput?.draws ?? [],
    );
    if (!selPass.ok) return selPass;

    const packedRes = builder.createTexture('outline-selected-depth', {
      format: msaa ? 'rgba32float' : 'rgba16float',
    });
    if (!packedRes.ok) return packedRes;
    let depthCopyBg = 0 as BindingSetId;
    const depthCopyPass = builder.addRasterPass('outline-depth-copy', {
      reads: [depthRes.value],
      colorAttachments: [
        { target: packedRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
      ],
      prepare(_frame, res) {
        const b = res.beginBindingSet();
        res.bindTexture(b, 0, depthRes.value);
        depthCopyBg = b.finish();
      },
      encode(pass) {
        pass.drawFullscreen(msaa ? depthCopy4x.value : depthCopy1x.value, depthCopyBg);
      },
    });
    if (!depthCopyPass.ok) return depthCopyPass;

    const sceneDepthRead =
      targets.sceneDepth !== undefined
        ? builder.view(targets.sceneDepth, { aspect: 'depth-only' })
        : depthRes.value;
    const maskRes = builder.createTexture('outline-mask', { format: 'rgba16float' });
    if (!maskRes.ok) return maskRes;
    let classifyBg = 0 as BindingSetId;
    const classifyPass = builder.addRasterPass('outline-classify', {
      reads: [packedRes.value, sceneDepthRead],
      colorAttachments: [
        { target: maskRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
      ],
      prepare(_frame, res) {
        const b = res.beginBindingSet();
        res.bindTexture(b, 0, packedRes.value);
        res.bindTexture(b, 1, sceneDepthRead);
        classifyBg = b.finish();
      },
      encode(pass) {
        pass.drawFullscreen(msaa ? classify4x.value : classify1x.value, classifyBg);
      },
    });
    if (!classifyPass.ok) return classifyPass;

    const expandedRes = builder.createTexture('outline-expanded', { format: 'rgba16float' });
    if (!expandedRes.ok) return expandedRes;
    const defaultParams = new Uint8Array(32);
    let horizBg = 0 as BindingSetId;
    const horizPass = builder.addRasterPass('outline-horizontal', {
      reads: [maskRes.value],
      colorAttachments: [
        { target: expandedRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
      ],
      prepare(_frame, res) {
        const u = res.writeUniform(currentInput?.paramsBytes ?? defaultParams);
        const b = res.beginBindingSet();
        res.bindTexture(b, 0, maskRes.value);
        b.bindUniformSlice(1, u.offset, u.length);
        horizBg = b.finish();
      },
      encode(pass) {
        pass.drawFullscreen(horizontalShader.value, horizBg);
      },
    });
    if (!horizPass.ok) return horizPass;

    const outRes = builder.createTexture('outline-color', { format: 'rgba16float' });
    if (!outRes.ok) return outRes;
    let compBg = 0 as BindingSetId;
    const compPass = builder.addRasterPass('outline-composite', {
      reads: [inputColor, maskRes.value, expandedRes.value],
      colorAttachments: [
        { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
      ],
      prepare(_frame, res) {
        const u = res.writeUniform(currentInput?.paramsBytes ?? defaultParams);
        const b = res.beginBindingSet();
        res.bindTexture(b, 0, inputColor);
        b.bindUniformSlice(1, u.offset, u.length);
        res.bindTexture(b, 2, maskRes.value);
        res.bindTexture(b, 3, expandedRes.value);
        compBg = b.finish();
      },
      encode(pass) {
        const sh =
          currentInput?.premultipliedScene === true
            ? compositePremulShader.value
            : compositeShader.value;
        pass.drawFullscreen(sh, compBg);
      },
    });
    if (!compPass.ok) return compPass;

    targets.setCurrentColor?.(outRes.value);
    return ok(undefined);
  };

  const installDistanceOutline = (
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    targets: KernelPipelineTargets,
    firstStep: number,
  ): Result<void, KernelError> => {
    const inputColor = targets.currentColor ?? targets.sceneColor;
    const msaa = targets.extras?.msaaColor !== undefined;
    const defaultDistParams = new Uint8Array(672);

    const channelGetters: readonly (() => readonly OutlineKernelDrawItem[])[] = [
      () => currentInput?.draws ?? [],
      () => currentInput?.focusDraws ?? [],
      () => currentInput?.accentDraws ?? [],
      () => currentInput?.largeDraws ?? [],
    ];
    const packedChannels: KernelGraphTextureHandle[] = [];
    for (let i = 0; i < 4; i += 1) {
      const covRes = builder.createTexture(`outline-distance-coverage-${i}`, {
        format: 'rgba16float',
      });
      if (!covRes.ok) return covRes;
      const depthRes = builder.createTexture(`outline-distance-depth-${i}`, {
        format: 'depth32float',
      });
      if (!depthRes.ok) return depthRes;
      const getter = channelGetters[i] ?? (() => []);
      const selRes = addSelectionRasterPass(
        builder,
        `outline-distance-selection-${i}`,
        covRes.value,
        depthRes.value,
        1,
        getter,
      );
      if (!selRes.ok) return selRes;

      const packedRes = builder.createTexture(`outline-distance-packed-${i}`, {
        format: 'rgba16float',
      });
      if (!packedRes.ok) return packedRes;
      let copyBg = 0 as BindingSetId;
      const copyRes = builder.addRasterPass(`outline-distance-depth-copy-${i}`, {
        reads: [depthRes.value],
        colorAttachments: [
          { target: packedRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
        ],
        prepare(_frame, res) {
          const b = res.beginBindingSet();
          res.bindTexture(b, 0, depthRes.value);
          copyBg = b.finish();
        },
        encode(pass) {
          pass.drawFullscreen(depthCopy1x.value, copyBg);
        },
      });
      if (!copyRes.ok) return copyRes;
      packedChannels.push(packedRes.value);
    }

    const sceneDepthRead =
      targets.sceneDepth !== undefined
        ? builder.view(targets.sceneDepth, { aspect: 'depth-only' })
        : (packedChannels[0] as KernelGraphTextureHandle);
    const seedRes = builder.createTexture('outline-distance-seed', { format: 'rgba16float' });
    if (!seedRes.ok) return seedRes;
    const baseCh = packedChannels[0] as KernelGraphTextureHandle;
    const focusCh = packedChannels[1] as KernelGraphTextureHandle;
    const accentCh = packedChannels[2] as KernelGraphTextureHandle;
    const largeCh = packedChannels[3] as KernelGraphTextureHandle;

    let seedBg = 0 as BindingSetId;
    const seedPass = builder.addRasterPass('outline-distance-seed', {
      reads: [baseCh, sceneDepthRead, focusCh, accentCh, largeCh],
      colorAttachments: [
        { target: seedRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
      ],
      prepare(_frame, res) {
        const u = res.writeUniform(currentInput?.paramsBytes ?? defaultDistParams);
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
        pass.drawFullscreen(msaa ? distSeed4x.value : distSeed1x.value, seedBg);
      },
    });
    if (!seedPass.ok) return seedPass;

    // JFA+1 rounds: firstStep, firstStep/2, ..., 2, 1, 1
    const steps: number[] = [];
    for (let s = Math.max(1, firstStep); s >= 1; s = s === 1 ? 0 : s >> 1) {
      steps.push(s);
    }
    steps.push(1);

    let currentSeeds = seedRes.value;
    for (let round = 0; round < steps.length; round += 1) {
      const step = steps[round] ?? 1;
      const shRes = getFloodShader(step);
      if (!shRes.ok) return shRes;
      const floodOutRes = builder.createTexture(`outline-distance-flood-${round}`, {
        format: 'rgba16float',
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
          const u = res.writeUniform(currentInput?.paramsBytes ?? defaultDistParams);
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

    const outRes = builder.createTexture('outline-distance-color', { format: 'rgba16float' });
    if (!outRes.ok) return outRes;
    const finalSeeds = currentSeeds;
    let compBg = 0 as BindingSetId;
    const compPass = builder.addRasterPass('outline-distance-composite', {
      reads: [inputColor, sceneDepthRead, finalSeeds],
      colorAttachments: [
        { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
      ],
      prepare(_frame, res) {
        const u = res.writeUniform(currentInput?.paramsBytes ?? defaultDistParams);
        const b = res.beginBindingSet();
        res.bindTexture(b, 0, inputColor);
        b.bindUniformSlice(1, u.offset, u.length);
        res.bindTexture(b, 2, sceneDepthRead);
        res.bindTexture(b, 3, finalSeeds);
        compBg = b.finish();
      },
      encode(pass) {
        pass.drawFullscreen(msaa ? distComposite4x.value : distComposite1x.value, compBg);
      },
    });
    if (!compPass.ok) return compPass;

    targets.setCurrentColor?.(outRes.value);
    return ok(undefined);
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: FEATURE_OUTLINE,
    get stage(): KernelRenderFeatureStage {
      // Non-distance outline composites in Linear LDR post-tonemap; distance outline stays in HDR before-post.
      return installedMode === 'standard' ? 'post' : 'before-post';
    },
    after: ['kernel.gtao', 'kernel.taa', 'kernel.tsr', 'kernel.auto-exposure'],
    before: ['kernel.camera-post-effects'],
    install(builder, targets) {
      if (installedMode === 'off') return ok(undefined);
      if (installedMode === 'distance') {
        return installDistanceOutline(builder, targets, installedFirstStep);
      }
      return installStandardOutline(builder, targets);
    },
  };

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
      for (const sid of registeredShaders) assets.destroyShaderProgram(sid);
      registeredShaders.length = 0;
      floodShaders.clear();
      assets.destroyTexture(whiteTexId);
      assets.destroySampler(linearSamplerId);
      currentInput = undefined;
      installedMode = 'off';
      installedFirstStep = 0;
    },
  });
}
