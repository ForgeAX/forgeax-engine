// Physical thin-lens Depth of Field (Diaphragm DoF) KernelRenderFeature.
// Consumes the single authoritative WGSL shaders (`DEPTH_OF_FIELD_WGSL`,
// `DEPTH_OF_FIELD_MSAA_WGSL`, `DEPTH_OF_FIELD_TILES_WGSL`) from `@forgeax/engine-shader`
// and runs on `stage: 'after-transparent'` (strictly before TAA/TSR `'before-post'`) so
// temporal antialiasing / super-resolution resolves the pre-tonemap bokeh.

import {
  DEPTH_OF_FIELD_MSAA_WGSL,
  DEPTH_OF_FIELD_TILES_WGSL,
  DEPTH_OF_FIELD_WGSL,
} from '../../embedded-wgsl.js';
import type {
  KernelGraphTextureHandle,
  KernelGraphTextureViewHandle,
  KernelOwnedAssetApi,
  KernelPipelineTargets,
  KernelRenderFeature,
  KernelRenderFeatureStage,
  KernelRenderGraphBuilderLike,
} from '../kernel-interfaces.js';
import { COLOR_DOMAIN_LINEAR_HDR } from '../kernel-interfaces.js';
import type { BindingSetId, BufferId, SamplerId, ShaderProgramId } from '../kernel-primitives.js';
import { type KernelError, ok, type Result } from '../kernel-primitives.js';
import { resolveRenderScaledExtent } from '../math.js';
import type {
  KernelStandardDepthOfFieldInput,
  KernelStandardPipelineFrame,
} from '../pipeline-types.js';

const GPU_BUF_UNIFORM = 0x40;
const GPU_BUF_COPY_DST = 0x08;
const GPU_BUF_COPY_SRC = 0x04;
const UNIFORM_RW_USAGE = GPU_BUF_UNIFORM | GPU_BUF_COPY_DST | GPU_BUF_COPY_SRC;
const DOF_PARAMS_BYTES = 64;
const DOF_TILE_SIZE = 16;
const MAX_SAFE_INFINITE_FAR_RATIO = 1e6;
const MAX_SAFE_FAR = 1e30;

export type DepthOfFieldBlurSide = 'both' | 'near' | 'far';

export interface DepthOfFieldKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly blurSide?: DepthOfFieldBlurSide | undefined;
  readonly isMsaaDepth?: boolean | undefined;
  readonly outputWidth?: number | undefined;
  readonly outputHeight?: number | undefined;
  readonly supportsCompute?: boolean | undefined;
  /** Whether write-only storage textures are available for compute tile reduction (default true when compute). */
  readonly supportsStorageTexture?: boolean | undefined;
  /** Whether backend supports `texture_depth_multisampled_2d` (false on WebGL2). */
  readonly supportsMsaaDepth?: boolean | undefined;
  /** Whether `rg16float` color attachments are renderable (halves CoC bandwidth from 8 to 4 B/px). */
  readonly rg16floatRenderable?: boolean | undefined;
  /** Whether `rgba16float` color attachments are renderable for prefilter/gather intermediates (default `true`). */
  readonly rgba16floatRenderable?: boolean | undefined;
}

export interface DepthOfFieldKernelInspection {
  readonly enabled: boolean;
  readonly status: 'active' | 'off';
  readonly blurSide: DepthOfFieldBlurSide;
  readonly passCount: number;
  readonly outputExtent: { readonly width: number; readonly height: number };
  readonly workExtent: { readonly width: number; readonly height: number };
  readonly passNames: readonly string[];
}

export interface DepthOfFieldKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly featureName: string;
  /**
   * Synchronize graph-level DoF topology (blur side, MSAA depth, scene extent).
   * Returns `true` if the render graph needs recompilation.
   */
  configureTopology(next: {
    readonly blurSide: DepthOfFieldBlurSide;
    readonly isMsaaDepth: boolean;
    readonly outputWidth: number;
    readonly outputHeight: number;
  }): boolean;
  /** Report the real GPU DoF inspection snapshot for the last compiled/executed configuration. */
  inspect(enabled: boolean): DepthOfFieldKernelInspection;
  dispose(): void;
}

function resolveDofSceneExtent(
  surfaceWidth: number,
  surfaceHeight: number,
  renderScale: number | undefined,
): { readonly width: number; readonly height: number } {
  return resolveRenderScaledExtent(surfaceWidth, surfaceHeight, renderScale);
}

/**
 * Sanitizes camera `[near, far]` for Reverse-Z `linearDepth()` in `depth-of-field.wgsl`
 * (including infinite Reverse-Z projections where `far` is `Infinity`, `<= near`, or so large
 * that `Math.fround(near / far)` underflows to `0`).
 */
export function sanitizeDofDepthRange(near: number, far: number): readonly [number, number] {
  const safeNear = Number.isFinite(near) && near > 0 ? Math.fround(Math.max(1e-4, near)) : 0.1;
  const fallbackFar = Math.min(
    MAX_SAFE_FAR,
    Math.max(safeNear * MAX_SAFE_INFINITE_FAR_RATIO, safeNear + 1000),
  );
  if (!Number.isFinite(far) || far <= safeNear) {
    return [safeNear, Math.fround(fallbackFar)];
  }
  const f32Far = Math.fround(Math.min(far, MAX_SAFE_FAR));
  const ratio = Math.fround(safeNear / f32Far);
  if (!Number.isFinite(ratio) || ratio <= 0) {
    return [safeNear, Math.fround(fallbackFar)];
  }
  return [safeNear, f32Far];
}

function packSafeDofUboBytes(
  dof: KernelStandardDepthOfFieldInput,
  internalWidth: number,
  internalHeight: number,
  scratchF32: Float32Array,
  scratchBytes: Uint8Array,
): Uint8Array {
  if (dof.uboBytes.byteLength === DOF_PARAMS_BYTES) {
    scratchBytes.set(dof.uboBytes);
    const [safeNear, safeFar] = sanitizeDofDepthRange(
      scratchF32[8] ?? dof.near,
      scratchF32[9] ?? dof.far,
    );
    scratchF32[8] = safeNear;
    scratchF32[9] = safeFar;
    return scratchBytes;
  }
  const focus = Math.max(1e-3, dof.focusDistance);
  const focal = Math.max(1e-4, dof.focalLength);
  const fStop = Math.max(0.1, dof.fStop);
  const sensor = Math.max(1e-4, dof.sensorHeight);
  const sideCode = dof.blurSide === 'near' ? 1 : dof.blurSide === 'far' ? 2 : 0;
  const qualCode = dof.quality === 'low' ? 0 : dof.quality === 'high' ? 2 : 1;
  const denom = Math.max(1e-6, focus - focal);
  const opticalScale = (focal / sensor / (2 * fStop)) * (focal / denom);
  const cocCoeff = opticalScale * internalHeight;
  const [safeNear, safeFar] = sanitizeDofDepthRange(dof.near, dof.far);
  scratchF32.set([
    focus,
    fStop,
    sensor,
    focal,
    internalHeight,
    dof.maxRadiusPixels,
    sideCode,
    qualCode,
    safeNear,
    safeFar,
    internalWidth,
    0,
    cocCoeff,
    0,
    0,
    0,
  ]);
  return scratchBytes;
}

function resolveDofDepthTarget(targets: KernelPipelineTargets): {
  readonly resolved1x: KernelGraphTextureHandle | undefined;
  readonly depthTarget: KernelGraphTextureHandle | undefined;
} {
  const resolved1x =
    targets.resolvedDepth ?? targets.extras?.resolvedDepth ?? targets.extras?.['opaque-depth'];
  return { resolved1x, depthTarget: resolved1x ?? targets.sceneDepth };
}

function resolveDofDepthSampleCount(
  depthTarget: KernelGraphTextureHandle,
  targets: KernelPipelineTargets,
  resolved1x: KernelGraphTextureHandle | undefined,
  configuredMsaa: boolean,
): 1 | 4 {
  const explicit = (depthTarget as { readonly sampleCount?: number }).sampleCount;
  if (typeof explicit === 'number') {
    return explicit > 1 ? 4 : 1;
  }
  if (resolved1x !== undefined) return 1;
  if (targets.extras?.['msaa-center-only'] !== undefined) return 1;
  if (targets.extras?.msaaColor !== undefined) return 4;
  if (targets.extras?.['pre-dof-color'] !== undefined) return 1;
  return configuredMsaa ? 4 : 1;
}

function resolveDofInternalExtent(
  targets: KernelPipelineTargets,
  activeWidth: number,
  activeHeight: number,
  hasConfiguredExtent: boolean,
): { readonly width: number; readonly height: number } {
  if (targets.sceneExtent !== undefined) {
    return {
      width: Math.max(1, targets.sceneExtent.width | 0),
      height: Math.max(1, targets.sceneExtent.height | 0),
    };
  }
  if (hasConfiguredExtent && targets.sceneScale !== undefined && targets.sceneScale < 0.999) {
    return resolveDofSceneExtent(activeWidth, activeHeight, targets.sceneScale);
  }
  return {
    width: Math.max(1, activeWidth | 0),
    height: Math.max(1, activeHeight | 0),
  };
}

function resolveTargetHdrFormat(
  targets: KernelPipelineTargets,
  optionHdrFormat: GPUTextureFormat | undefined,
): GPUTextureFormat {
  const targetsWithHdr = targets as KernelPipelineTargets & {
    readonly hdrFormat?: GPUTextureFormat | undefined;
  };
  return targetsWithHdr.hdrFormat ?? optionHdrFormat ?? targets.sceneColor.format ?? 'rgba16float';
}

interface DofShaderLookup {
  readonly ensureRaster: (
    key: string,
    code: string,
    fragmentEntryPoint: string,
    colorFormats: readonly GPUTextureFormat[],
  ) => ShaderProgramId | 0;
  readonly ensureCompute: (key: string, code: string, entryPoint: string) => ShaderProgramId | 0;
}

interface DofSharedContext {
  readonly builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;
  readonly uboBuf: BufferId;
  readonly linearSampler: SamplerId;
  readonly isActive: () => boolean;
}

function addDofTilePasses(
  ctx: DofSharedContext,
  shaders: DofShaderLookup,
  cocTex: KernelGraphTextureHandle,
  tileRadTex: KernelGraphTextureHandle,
  tileInfTex: KernelGraphTextureHandle,
  tileW: number,
  tileH: number,
  useComputeTiles: boolean,
  tileFormat: 'rgba8unorm' | 'rg8unorm',
): Result<void, KernelError> {
  if (useComputeTiles) {
    const reduceCompute = shaders.ensureCompute(
      'tiles-reduce',
      DEPTH_OF_FIELD_TILES_WGSL,
      'reduce_tiles',
    );
    const expandCompute = shaders.ensureCompute(
      'tiles-expand',
      DEPTH_OF_FIELD_TILES_WGSL,
      'expand_tiles',
    );
    let tileRadBg: BindingSetId | 0 = 0;
    let tileInfBg: BindingSetId | 0 = 0;
    return ctx.builder.addComputePass('dof-tiles', {
      textureReads: [cocTex],
      textureWrites: [tileRadTex, tileInfTex],
      prepare(_frame, res) {
        if (!ctx.isActive()) {
          tileRadBg = 0;
          tileInfBg = 0;
          return;
        }
        const b1 = res.beginBindingSet();
        res.bindTexture(b1, 0, cocTex);
        res.bindTexture(b1, 1, tileRadTex);
        b1.bindBuffer(2, ctx.uboBuf, 0);
        tileRadBg = b1.finish();

        const b2 = res.beginBindingSet();
        res.bindTexture(b2, 0, tileRadTex);
        res.bindTexture(b2, 1, tileInfTex);
        b2.bindBuffer(2, ctx.uboBuf, 0);
        tileInfBg = b2.finish();
      },
      encode(pass) {
        if (
          !ctx.isActive() ||
          tileRadBg === 0 ||
          tileInfBg === 0 ||
          reduceCompute === 0 ||
          expandCompute === 0
        ) {
          return;
        }
        pass.dispatch(reduceCompute, tileRadBg as BindingSetId, 0, 0, tileW, tileH, 1);
        pass.dispatch(
          expandCompute,
          tileInfBg as BindingSetId,
          0,
          0,
          Math.max(1, Math.ceil(tileW / 8)),
          Math.max(1, Math.ceil(tileH / 8)),
          1,
        );
      },
    });
  }

  const tileRadiusShader = shaders.ensureRaster(
    `tile-radius:${tileFormat}`,
    DEPTH_OF_FIELD_WGSL,
    'fs_tile_radius',
    [tileFormat],
  );
  const tileInfShader = shaders.ensureRaster(
    `tile-influence:${tileFormat}`,
    DEPTH_OF_FIELD_WGSL,
    'fs_tile_influence',
    [tileFormat],
  );
  let tileRadBg: BindingSetId | 0 = 0;
  const tileRadPass = ctx.builder.addRasterPass('dof-tile-radius', {
    reads: [cocTex],
    colorAttachments: [
      { target: tileRadTex, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    prepare(_frame, res) {
      if (!ctx.isActive()) {
        tileRadBg = 0;
        return;
      }
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, cocTex);
      b.bindBuffer(2, ctx.uboBuf, 0);
      tileRadBg = b.finish();
    },
    encode(pass) {
      if (!ctx.isActive() || tileRadBg === 0 || tileRadiusShader === 0) return;
      pass.setShaderPipeline(tileRadiusShader, 0, 1, 0);
      pass.setBindGroup(1, tileRadBg as BindingSetId);
      pass.draw(3, 1, 0, 0);
    },
  });
  if (!tileRadPass.ok) return tileRadPass;

  let tileInfBg: BindingSetId | 0 = 0;
  return ctx.builder.addRasterPass('dof-tile-influence', {
    reads: [tileRadTex],
    colorAttachments: [
      { target: tileInfTex, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    prepare(_frame, res) {
      if (!ctx.isActive()) {
        tileInfBg = 0;
        return;
      }
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, tileRadTex);
      b.bindBuffer(2, ctx.uboBuf, 0);
      tileInfBg = b.finish();
    },
    encode(pass) {
      if (!ctx.isActive() || tileInfBg === 0 || tileInfShader === 0) return;
      pass.setShaderPipeline(tileInfShader, 0, 1, 0);
      pass.setBindGroup(1, tileInfBg as BindingSetId);
      pass.draw(3, 1, 0, 0);
    },
  });
}

function addDofPrefilterPass(
  ctx: DofSharedContext,
  passName: string,
  shader: ShaderProgramId | 0,
  srcColor: KernelGraphTextureHandle,
  depthView: KernelGraphTextureViewHandle,
  cocTex: KernelGraphTextureHandle,
  tileInfTex: KernelGraphTextureHandle,
  outColor: KernelGraphTextureHandle,
  outMeta: KernelGraphTextureHandle,
): Result<void, KernelError> {
  let bg: BindingSetId | 0 = 0;
  return ctx.builder.addRasterPass(passName, {
    reads: [srcColor, depthView, cocTex, tileInfTex],
    colorAttachments: [
      { target: outColor, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
      { target: outMeta, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    prepare(_frame, res) {
      if (!ctx.isActive()) {
        bg = 0;
        return;
      }
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, srcColor);
      b.bindSampler(1, ctx.linearSampler);
      b.bindBuffer(2, ctx.uboBuf, 0);
      res.bindTexture(b, 3, depthView);
      res.bindTexture(b, 5, cocTex);
      res.bindTexture(b, 6, tileInfTex);
      bg = b.finish();
    },
    encode(pass) {
      if (!ctx.isActive() || bg === 0 || shader === 0) return;
      pass.setShaderPipeline(shader, 0, 1, 0);
      pass.setBindGroup(1, bg as BindingSetId);
      pass.draw(3, 1, 0, 0);
    },
  });
}

function buildDofGatherAttachments(
  side: DepthOfFieldBlurSide,
  nearGatherTex: KernelGraphTextureHandle | undefined,
  farGatherTex: KernelGraphTextureHandle | undefined,
  bgGatherTex: KernelGraphTextureHandle | undefined,
) {
  const clearColor = [0, 0, 0, 0] as const;
  if (side === 'both') {
    return [
      {
        target: nearGatherTex as KernelGraphTextureHandle,
        loadOp: 'clear' as const,
        storeOp: 'store' as const,
        clearColor,
      },
      {
        target: farGatherTex as KernelGraphTextureHandle,
        loadOp: 'clear' as const,
        storeOp: 'store' as const,
        clearColor,
      },
      {
        target: bgGatherTex as KernelGraphTextureHandle,
        loadOp: 'clear' as const,
        storeOp: 'store' as const,
        clearColor,
      },
    ];
  }
  if (side === 'near') {
    return [
      {
        target: nearGatherTex as KernelGraphTextureHandle,
        loadOp: 'clear' as const,
        storeOp: 'store' as const,
        clearColor,
      },
      {
        target: bgGatherTex as KernelGraphTextureHandle,
        loadOp: 'clear' as const,
        storeOp: 'store' as const,
        clearColor,
      },
    ];
  }
  return [
    {
      target: farGatherTex as KernelGraphTextureHandle,
      loadOp: 'clear' as const,
      storeOp: 'store' as const,
      clearColor,
    },
  ];
}

interface DofGatherInputs {
  readonly side: DepthOfFieldBlurSide;
  readonly shader: ShaderProgramId | 0;
  readonly srcColor: KernelGraphTextureHandle;
  readonly depthView: KernelGraphTextureViewHandle;
  readonly cocTex: KernelGraphTextureHandle;
  readonly tileInfTex: KernelGraphTextureHandle;
  readonly nearPreColor: KernelGraphTextureHandle | undefined;
  readonly nearPreMeta: KernelGraphTextureHandle | undefined;
  readonly farPreColor: KernelGraphTextureHandle | undefined;
  readonly farPreMeta: KernelGraphTextureHandle | undefined;
  readonly nearGatherTex: KernelGraphTextureHandle | undefined;
  readonly farGatherTex: KernelGraphTextureHandle | undefined;
  readonly bgGatherTex: KernelGraphTextureHandle | undefined;
}

function addDofGatherPass(
  ctx: DofSharedContext,
  input: DofGatherInputs,
): Result<void, KernelError> {
  const reads: (KernelGraphTextureHandle | KernelGraphTextureViewHandle)[] = [
    input.srcColor,
    input.depthView,
    input.cocTex,
    input.tileInfTex,
  ];
  if (input.nearPreColor !== undefined) reads.push(input.nearPreColor);
  if (input.nearPreMeta !== undefined) reads.push(input.nearPreMeta);
  if (input.farPreColor !== undefined) reads.push(input.farPreColor);
  if (input.farPreMeta !== undefined) reads.push(input.farPreMeta);

  let gatherBg: BindingSetId | 0 = 0;
  return ctx.builder.addRasterPass(`dof-gather-${input.side}`, {
    reads,
    colorAttachments: buildDofGatherAttachments(
      input.side,
      input.nearGatherTex,
      input.farGatherTex,
      input.bgGatherTex,
    ),
    prepare(_frame, res) {
      if (!ctx.isActive()) {
        gatherBg = 0;
        return;
      }
      const b = res.beginBindingSet();
      // gather() statically references bindings 0,1,2,3,5,6,7,8,9,10.
      res.bindTexture(b, 0, input.nearPreColor ?? input.srcColor);
      b.bindSampler(1, ctx.linearSampler);
      b.bindBuffer(2, ctx.uboBuf, 0);
      res.bindTexture(b, 3, input.depthView);
      res.bindTexture(b, 5, input.cocTex);
      res.bindTexture(b, 6, input.nearPreMeta ?? input.cocTex);
      res.bindTexture(b, 7, input.farPreMeta ?? input.cocTex);
      res.bindTexture(b, 8, input.farPreColor ?? input.srcColor);
      res.bindTexture(b, 9, input.srcColor);
      res.bindTexture(b, 10, input.tileInfTex);
      gatherBg = b.finish();
    },
    encode(pass) {
      if (!ctx.isActive() || gatherBg === 0 || input.shader === 0) return;
      pass.setShaderPipeline(input.shader, 0, 1, 0);
      pass.setBindGroup(1, gatherBg as BindingSetId);
      pass.draw(3, 1, 0, 0);
    },
  });
}

function addDofCompositePass(
  ctx: DofSharedContext,
  shader: ShaderProgramId | 0,
  srcColor: KernelGraphTextureHandle,
  depthView: KernelGraphTextureViewHandle,
  cocTex: KernelGraphTextureHandle,
  tileInfTex: KernelGraphTextureHandle,
  nearGatherTex: KernelGraphTextureHandle | undefined,
  farGatherTex: KernelGraphTextureHandle | undefined,
  bgGatherTex: KernelGraphTextureHandle | undefined,
  outColor: KernelGraphTextureHandle,
): Result<void, KernelError> {
  const reads: (KernelGraphTextureHandle | KernelGraphTextureViewHandle)[] = [
    srcColor,
    depthView,
    cocTex,
    tileInfTex,
  ];
  if (nearGatherTex !== undefined) reads.push(nearGatherTex);
  if (farGatherTex !== undefined) reads.push(farGatherTex);
  if (bgGatherTex !== undefined) reads.push(bgGatherTex);

  let compBg: BindingSetId | 0 = 0;
  return ctx.builder.addRasterPass('dof-composite', {
    reads,
    colorAttachments: [
      { target: outColor, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(_frame, res) {
      if (!ctx.isActive()) {
        compBg = 0;
        return;
      }
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, srcColor);
      b.bindSampler(1, ctx.linearSampler);
      b.bindBuffer(2, ctx.uboBuf, 0);
      res.bindTexture(b, 3, depthView);
      res.bindTexture(b, 5, cocTex);
      res.bindTexture(b, 6, nearGatherTex ?? cocTex);
      res.bindTexture(b, 7, farGatherTex ?? cocTex);
      res.bindTexture(b, 8, bgGatherTex ?? cocTex);
      res.bindTexture(b, 9, tileInfTex);
      compBg = b.finish();
    },
    encode(pass) {
      if (!ctx.isActive() || compBg === 0 || shader === 0) return;
      pass.setShaderPipeline(shader, 0, 1, 0);
      pass.setBindGroup(1, compBg as BindingSetId);
      pass.draw(3, 1, 0, 0);
    },
  });
}

interface DofSideTargets {
  readonly nearPreColor: KernelGraphTextureHandle | undefined;
  readonly nearPreMeta: KernelGraphTextureHandle | undefined;
  readonly farPreColor: KernelGraphTextureHandle | undefined;
  readonly farPreMeta: KernelGraphTextureHandle | undefined;
  readonly nearGatherTex: KernelGraphTextureHandle | undefined;
  readonly farGatherTex: KernelGraphTextureHandle | undefined;
  readonly bgGatherTex: KernelGraphTextureHandle | undefined;
}

function allocateDofSideTargets(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  useNear: boolean,
  useFar: boolean,
  workFormat: GPUTextureFormat,
  workW: number,
  workH: number,
): Result<DofSideTargets, KernelError> {
  const halfDesc = {
    format: workFormat,
    width: workW,
    height: workH,
    colorDomain: COLOR_DOMAIN_LINEAR_HDR,
  } as const;
  let nearPreColor: KernelGraphTextureHandle | undefined;
  let nearPreMeta: KernelGraphTextureHandle | undefined;
  let nearGatherTex: KernelGraphTextureHandle | undefined;
  let bgGatherTex: KernelGraphTextureHandle | undefined;
  if (useNear) {
    const c = builder.createTexture('dof-prefilter-near-color', halfDesc);
    if (!c.ok) return c;
    const m = builder.createTexture('dof-prefilter-near-meta', halfDesc);
    if (!m.ok) return m;
    const n = builder.createTexture('dof-gather-near-tex', halfDesc);
    if (!n.ok) return n;
    const bg = builder.createTexture('dof-gather-bg-tex', halfDesc);
    if (!bg.ok) return bg;
    nearPreColor = c.value;
    nearPreMeta = m.value;
    nearGatherTex = n.value;
    bgGatherTex = bg.value;
  }

  let farPreColor: KernelGraphTextureHandle | undefined;
  let farPreMeta: KernelGraphTextureHandle | undefined;
  let farGatherTex: KernelGraphTextureHandle | undefined;
  if (useFar) {
    const c = builder.createTexture('dof-prefilter-far-color', halfDesc);
    if (!c.ok) return c;
    const m = builder.createTexture('dof-prefilter-far-meta', halfDesc);
    if (!m.ok) return m;
    const f = builder.createTexture('dof-gather-far-tex', halfDesc);
    if (!f.ok) return f;
    farPreColor = c.value;
    farPreMeta = m.value;
    farGatherTex = f.value;
  }

  return ok({
    nearPreColor,
    nearPreMeta,
    farPreColor,
    farPreMeta,
    nearGatherTex,
    farGatherTex,
    bgGatherTex,
  });
}

/**
 * Constructs the physical multi-pass Depth of Field `KernelRenderFeature`.
 * Runs CoC -> Tile Radius / Influence (fused compute `'dof-tiles'` when supported, else raster
 * `'rg8unorm'`) -> Prefilter (Near/Far at explicit `ceil(internalW/2) x ceil(internalH/2)`) ->
 * Gather -> Composite directly on GPU using `@forgeax/engine-shader` WGSL entry points.
 */
export function createDepthOfFieldKernelFeature(
  assets: KernelOwnedAssetApi,
  options: DepthOfFieldKernelFeatureOptions = {},
): Result<DepthOfFieldKernelFeatureHandle, KernelError> {
  const name = options.name ?? 'kernel.depth-of-field';
  const stage: KernelRenderFeatureStage = options.stage ?? 'after-transparent';
  const useComputeTiles =
    options.supportsCompute === true && options.supportsStorageTexture !== false;
  const allowMsaaDepth = options.supportsMsaaDepth !== false;
  const cocFormat: 'rg16float' | 'rgba16float' =
    options.rg16floatRenderable === false ? 'rgba16float' : 'rg16float';
  const workFormat: 'rgba16float' | 'rgba8unorm' =
    options.rgba16floatRenderable === false ? 'rgba8unorm' : 'rgba16float';
  const tileFormat: 'rgba8unorm' | 'rg8unorm' = useComputeTiles ? 'rgba8unorm' : 'rg8unorm';

  let activeSide: DepthOfFieldBlurSide = options.blurSide ?? 'both';
  let activeMsaa = options.isMsaaDepth === true;
  let hasConfiguredExtent = options.outputWidth !== undefined || options.outputHeight !== undefined;
  let activeWidth = Math.max(1, options.outputWidth ?? 1);
  let activeHeight = Math.max(1, options.outputHeight ?? 1);
  let lastInternalWidth = activeWidth;
  let lastInternalHeight = activeHeight;

  const uboRes = assets.createBuffer(
    { size: DOF_PARAMS_BYTES, usage: UNIFORM_RW_USAGE, label: `${name}.params` },
    new Uint8Array(DOF_PARAMS_BYTES),
  );
  if (!uboRes.ok) return uboRes;
  const uboBuf: BufferId = uboRes.value;

  const samplerRes = assets.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'nearest',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    label: `${name}.linear-sampler`,
  });
  if (!samplerRes.ok) {
    assets.destroyBuffer(uboBuf);
    return samplerRes;
  }
  const linearSampler: SamplerId = samplerRes.value;

  const uboScratchF32 = new Float32Array(DOF_PARAMS_BYTES / 4);
  const uboScratchBytes = new Uint8Array(uboScratchF32.buffer);

  const shaderCache = new Map<string, ShaderProgramId>();
  const shaders: DofShaderLookup = {
    ensureRaster(key, code, fragmentEntryPoint, colorFormats) {
      const cached = shaderCache.get(key);
      if (cached !== undefined) return cached;
      const res = assets.registerShaderProgram({
        code,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint,
        layoutFamilyId: 0,
        colorFormats,
        label: `${name}.${key}`,
      });
      if (!res.ok) return 0;
      shaderCache.set(key, res.value);
      return res.value;
    },
    ensureCompute(key, code, entryPoint) {
      const cached = shaderCache.get(key);
      if (cached !== undefined) return cached;
      const res = assets.registerShaderProgram({
        code,
        computeEntryPoint: entryPoint,
        layoutFamilyId: 0,
        label: `${name}.${key}`,
      });
      if (!res.ok) return 0;
      shaderCache.set(key, res.value);
      return res.value;
    },
  };

  let lastPassNames: readonly string[] = [];

  const ensureDofShaders = (
    side: 'near' | 'far' | 'both',
    useNear: boolean,
    useFar: boolean,
    msaa: boolean,
    effectiveCocFormat: 'rg16float' | 'rgba16float',
    effectiveWorkFormat: 'rgba16float' | 'rgba8unorm',
    effectiveHdrFormat: GPUTextureFormat,
  ) => {
    const wgsl = msaa ? DEPTH_OF_FIELD_MSAA_WGSL : DEPTH_OF_FIELD_WGSL;
    const msaaKey = msaa ? 'msaa' : '1x';
    const gatherFormats: readonly GPUTextureFormat[] =
      side === 'both'
        ? [effectiveWorkFormat, effectiveWorkFormat, effectiveWorkFormat]
        : side === 'near'
          ? [effectiveWorkFormat, effectiveWorkFormat]
          : [effectiveWorkFormat];
    return {
      cocShader: shaders.ensureRaster(`coc:${msaaKey}:${effectiveCocFormat}`, wgsl, 'fs_coc', [
        effectiveCocFormat,
      ]),
      prefilterNearShader: useNear
        ? shaders.ensureRaster(
            `prefilter-near:${msaaKey}:${effectiveWorkFormat}`,
            wgsl,
            'fs_prefilter_near',
            [effectiveWorkFormat, effectiveWorkFormat],
          )
        : 0,
      prefilterFarShader: useFar
        ? shaders.ensureRaster(
            `prefilter-far:${msaaKey}:${effectiveWorkFormat}`,
            wgsl,
            'fs_prefilter_far',
            [effectiveWorkFormat, effectiveWorkFormat],
          )
        : 0,
      gatherShader: shaders.ensureRaster(
        `gather-${side}:${msaaKey}:${effectiveWorkFormat}`,
        wgsl,
        `fs_gather_${side}`,
        gatherFormats,
      ),
      compositeShader: shaders.ensureRaster(
        `composite:${msaaKey}:${effectiveHdrFormat}`,
        wgsl,
        'fs_composite',
        [effectiveHdrFormat],
      ),
    };
  };

  const installDofSidePrefilters = (
    ctx: DofSharedContext,
    installedPasses: string[],
    useNear: boolean,
    useFar: boolean,
    prefilterNearShader: ShaderProgramId | 0,
    prefilterFarShader: ShaderProgramId | 0,
    srcColor: KernelGraphTextureHandle,
    depthView: ReturnType<KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>['view']>,
    cocTex: KernelGraphTextureHandle,
    tileInfTex: KernelGraphTextureHandle,
    sideTargets: DofSideTargets,
  ): Result<void, KernelError> => {
    if (
      useNear &&
      sideTargets.nearPreColor !== undefined &&
      sideTargets.nearPreMeta !== undefined
    ) {
      installedPasses.push('dof-prefilter-near');
      const p = addDofPrefilterPass(
        ctx,
        'dof-prefilter-near',
        prefilterNearShader,
        srcColor,
        depthView,
        cocTex,
        tileInfTex,
        sideTargets.nearPreColor,
        sideTargets.nearPreMeta,
      );
      if (!p.ok) return p;
    }
    if (useFar && sideTargets.farPreColor !== undefined && sideTargets.farPreMeta !== undefined) {
      installedPasses.push('dof-prefilter-far');
      const p = addDofPrefilterPass(
        ctx,
        'dof-prefilter-far',
        prefilterFarShader,
        srcColor,
        depthView,
        cocTex,
        tileInfTex,
        sideTargets.farPreColor,
        sideTargets.farPreMeta,
      );
      if (!p.ok) return p;
    }
    return ok(undefined);
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name,
    stage,
    // Samples `sceneColor` and writes `dof-composite-out`.
    samplesSceneColorOnly: true,
    after: ['kernel.oit', 'kernel.vfx', 'kernel.volumetric-fog', 'kernel.water-advanced'],
    before: ['standard-light-shafts', 'kernel.debug-draw'],
    install(builder, targets) {
      const { resolved1x, depthTarget } = resolveDofDepthTarget(targets);
      if (depthTarget === undefined) return ok(undefined);
      const srcColor = targets.currentColor ?? targets.sceneColor;
      const depthView = builder.view(depthTarget, { aspect: 'depth-only' });
      const effectiveHdrFormat = resolveTargetHdrFormat(targets, options.hdrFormat);
      // CoC stores signed near/far radii (NEVER unsigned rg11b10ufloat); prefilter/gather require
      // an alpha channel for premultiplied bokeh weights (NEVER alpha-less rg11b10ufloat).
      // Reserve `effectiveHdrFormat` strictly for `dof-composite-out`.
      const effectiveCocFormat: 'rg16float' | 'rgba16float' = cocFormat;
      const effectiveWorkFormat: 'rgba16float' | 'rgba8unorm' =
        options.rgba16floatRenderable === false ||
        (options.rgba16floatRenderable === undefined && effectiveHdrFormat === 'rgba8unorm')
          ? 'rgba8unorm'
          : workFormat;

      const side = activeSide;
      const useNear = side === 'near' || side === 'both';
      const useFar = side === 'far' || side === 'both';
      const depthSampleCount = resolveDofDepthSampleCount(
        depthTarget,
        targets,
        resolved1x,
        activeMsaa,
      );
      const msaa = allowMsaaDepth && depthSampleCount > 1;

      const internal = resolveDofInternalExtent(
        targets,
        activeWidth,
        activeHeight,
        hasConfiguredExtent,
      );
      lastInternalWidth = internal.width;
      lastInternalHeight = internal.height;
      const workW = Math.max(1, Math.ceil(internal.width / 2));
      const workH = Math.max(1, Math.ceil(internal.height / 2));
      const tileW = Math.max(1, Math.ceil(internal.width / DOF_TILE_SIZE));
      const tileH = Math.max(1, Math.ceil(internal.height / DOF_TILE_SIZE));

      const { cocShader, prefilterNearShader, prefilterFarShader, gatherShader, compositeShader } =
        ensureDofShaders(
          side,
          useNear,
          useFar,
          msaa,
          effectiveCocFormat,
          effectiveWorkFormat,
          effectiveHdrFormat,
        );

      const cocRes = builder.createTexture('dof-coc-tex', {
        format: effectiveCocFormat,
        width: internal.width,
        height: internal.height,
        colorDomain: COLOR_DOMAIN_LINEAR_HDR,
      });
      if (!cocRes.ok) return cocRes;
      const tileRadRes = builder.createTexture('dof-tile-radius-tex', {
        format: tileFormat,
        width: tileW,
        height: tileH,
      });
      if (!tileRadRes.ok) return tileRadRes;
      const tileInfRes = builder.createTexture('dof-tile-influence-tex', {
        format: tileFormat,
        width: tileW,
        height: tileH,
      });
      if (!tileInfRes.ok) return tileInfRes;

      const sideTargetsRes = allocateDofSideTargets(
        builder,
        useNear,
        useFar,
        effectiveWorkFormat,
        workW,
        workH,
      );
      if (!sideTargetsRes.ok) return sideTargetsRes;
      const sideTargets = sideTargetsRes.value;

      const outRes = builder.createTexture('dof-composite-out', {
        format: effectiveHdrFormat,
        width: internal.width,
        height: internal.height,
        colorDomain: COLOR_DOMAIN_LINEAR_HDR,
      });
      if (!outRes.ok) return outRes;

      const installedPasses: string[] = useComputeTiles
        ? ['dof-coc', 'dof-tiles']
        : ['dof-coc', 'dof-tile-radius', 'dof-tile-influence'];

      let activeThisFrame = false;
      let cocBg: BindingSetId | 0 = 0;
      const ctx: DofSharedContext = {
        builder,
        uboBuf,
        linearSampler,
        isActive: () => activeThisFrame,
      };

      const cocPass = builder.addRasterPass('dof-coc', {
        reads: [depthView],
        colorAttachments: [
          { target: cocRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
        ],
        prepare(frame, res) {
          const dof = frame.camera.depthOfField;
          activeThisFrame = dof !== undefined && dof.maxRadiusPixels > 0;
          if (!activeThisFrame || dof === undefined) {
            cocBg = 0;
            return;
          }
          const bytes = packSafeDofUboBytes(
            dof,
            internal.width,
            internal.height,
            uboScratchF32,
            uboScratchBytes,
          );
          assets.writeBuffer(uboBuf, 0, bytes);
          const b = res.beginBindingSet();
          b.bindBuffer(2, uboBuf, 0);
          res.bindTexture(b, 3, depthView);
          cocBg = b.finish();
        },
        encode(pass) {
          if (!activeThisFrame || cocBg === 0 || cocShader === 0) return;
          pass.setShaderPipeline(cocShader, 0, 1, 0);
          pass.setBindGroup(1, cocBg as BindingSetId);
          pass.draw(3, 1, 0, 0);
        },
      });
      if (!cocPass.ok) return cocPass;

      const tilePassRes = addDofTilePasses(
        ctx,
        shaders,
        cocRes.value,
        tileRadRes.value,
        tileInfRes.value,
        tileW,
        tileH,
        useComputeTiles,
        tileFormat,
      );
      if (!tilePassRes.ok) return tilePassRes;

      const prefilterRes = installDofSidePrefilters(
        ctx,
        installedPasses,
        useNear,
        useFar,
        prefilterNearShader,
        prefilterFarShader,
        srcColor,
        depthView,
        cocRes.value,
        tileInfRes.value,
        sideTargets,
      );
      if (!prefilterRes.ok) return prefilterRes;

      installedPasses.push(`dof-gather-${side}`);
      const gatherPass = addDofGatherPass(ctx, {
        side,
        shader: gatherShader,
        srcColor,
        depthView,
        cocTex: cocRes.value,
        tileInfTex: tileInfRes.value,
        nearPreColor: sideTargets.nearPreColor,
        nearPreMeta: sideTargets.nearPreMeta,
        farPreColor: sideTargets.farPreColor,
        farPreMeta: sideTargets.farPreMeta,
        nearGatherTex: sideTargets.nearGatherTex,
        farGatherTex: sideTargets.farGatherTex,
        bgGatherTex: sideTargets.bgGatherTex,
      });
      if (!gatherPass.ok) return gatherPass;

      installedPasses.push('dof-composite');
      const compPass = addDofCompositePass(
        ctx,
        compositeShader,
        srcColor,
        depthView,
        cocRes.value,
        tileInfRes.value,
        sideTargets.nearGatherTex,
        sideTargets.farGatherTex,
        sideTargets.bgGatherTex,
        outRes.value,
      );
      if (!compPass.ok) return compPass;

      lastPassNames = Object.freeze(installedPasses);
      targets.setCurrentColor?.(outRes.value);
      return ok(undefined);
    },
  };

  return ok({
    feature,
    featureName: name,
    configureTopology(next) {
      const nextW = Math.max(1, next.outputWidth | 0);
      const nextH = Math.max(1, next.outputHeight | 0);
      const changed =
        activeSide !== next.blurSide ||
        activeMsaa !== next.isMsaaDepth ||
        activeWidth !== nextW ||
        activeHeight !== nextH;
      activeSide = next.blurSide;
      activeMsaa = next.isMsaaDepth;
      hasConfiguredExtent = true;
      activeWidth = nextW;
      activeHeight = nextH;
      lastInternalWidth = nextW;
      lastInternalHeight = nextH;
      return changed;
    },
    inspect(enabled) {
      if (!enabled) {
        return Object.freeze({
          enabled: false,
          status: 'off' as const,
          blurSide: activeSide,
          passCount: 0,
          outputExtent: Object.freeze({ width: 0, height: 0 }),
          workExtent: Object.freeze({ width: 0, height: 0 }),
          passNames: Object.freeze([]),
        });
      }
      const w = lastInternalWidth;
      const h = lastInternalHeight;
      return Object.freeze({
        enabled: true,
        status: 'active' as const,
        blurSide: activeSide,
        passCount:
          lastPassNames.length > 0
            ? lastPassNames.length
            : useComputeTiles
              ? activeSide === 'both'
                ? 6
                : 5
              : activeSide === 'both'
                ? 7
                : 6,
        outputExtent: Object.freeze({ width: w, height: h }),
        workExtent: Object.freeze({
          width: Math.max(1, Math.ceil(w / 2)),
          height: Math.max(1, Math.ceil(h / 2)),
        }),
        passNames: lastPassNames,
      });
    },
    dispose() {
      for (const shaderId of shaderCache.values()) {
        assets.destroyShaderProgram(shaderId);
      }
      shaderCache.clear();
      assets.destroySampler(linearSampler);
      assets.destroyBuffer(uboBuf);
    },
  });
}

export { resolveDofSceneExtent };
