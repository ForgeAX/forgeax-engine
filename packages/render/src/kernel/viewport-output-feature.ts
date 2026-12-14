// Fullscreen G-Buffer, Lumen GI, 3D World-Space Sparse Radiance Cache, and scene velocity visualizer
// KernelRenderFeature supporting all `ViewportOutputMode`s directly on `KernelRenderHost`.
import {
  type BindingSetId,
  type BufferId,
  type KernelAssetApi,
  type KernelError,
  type KernelGraphBufferHandle,
  type KernelGraphTextureHandle,
  type KernelGraphTextureRef,
  type KernelOwnedAssetApi,
  type KernelPipelineTargets,
  type KernelRenderFeature,
  type KernelRenderGraphBuilderLike,
  type KernelStandardPipelineFrame,
  kernelMat4Invert,
  kernelMat4Multiply,
  ok,
  type Result,
  type ShaderProgramId,
  TEXTURE_FORMAT_R32_UINT,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  type TextureFormatCode,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { RENDER_WGSL_ASSETS } from '@forgeax/engine-shader';
import {
  defaultViewportOutputInspection,
  type ViewportOutputCaveat,
  type ViewportOutputInspection,
  type ViewportOutputMode,
} from '../viewport-output-contract';

export const FEATURE_VIEWPORT_OUTPUT = 'kernel.viewport-output';
const AUTO_EXPOSURE_SLOT = 'auto-exposure-candidate';
const RC_SPARSE_MAX_PROBES = 8192;
const RC_SPHERE_RADIUS_SCALE = 0.055;
const DEFAULT_FP: ViewportOutputFrameParams = {
  width: 1,
  height: 1,
  near: 0.1,
  far: 1000,
  isOrtho: false,
  exposure: 1,
};

export interface ViewportOutputHostAdapter {
  installKernelFeature(
    feature: KernelRenderFeature<KernelStandardPipelineFrame>,
  ): Result<void, KernelError>;
  setFeatureEnabled(name: string, enabled: boolean): boolean;
}

export interface ViewportOutputFrameParams {
  readonly width: number;
  readonly height: number;
  readonly near: number;
  readonly far: number;
  readonly isOrtho: boolean;
  readonly exposure: number;
}

const MODE_ORDER =
  'lit base-color world-normal geometric-normal metallic roughness material-ao screen-ao emissive depth lighting-only overview indirect-gi reflections screen-probes radiance-cache gi-history velocity radiance-cache-surface radiance-cache-atlas'.split(
    ' ',
  );

function injectDepthTemplate(source: string, msaaDepth: boolean): string {
  return source
    .replaceAll('__FX_RTPL_0__', msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d')
    .replaceAll(
      '__FX_RTPL_1__',
      msaaDepth
        ? 'vec2<i32>(textureDimensions(t_depth))'
        : 'vec2<i32>(textureDimensions(t_depth, 0))',
    );
}

type OwnedRes = NonNullable<ReturnType<typeof createOwnedRes>>;

const RC_DEPTH_STENCIL = {
  format: 'depth32float' as const,
  depthWriteEnabled: true,
  depthCompare: 'greater-equal' as const,
};

function createOwnedRes(assets: KernelAssetApi, hdrFormat: GPUTextureFormat) {
  const shIds: ShaderProgramId[] = [];
  const txIds: TextureId[] = [];
  const bfIds: BufferId[] = [];
  const rollback = () => {
    for (const id of shIds) assets.destroyShaderProgram(id);
    for (const id of txIds) assets.destroyTexture(id);
    for (const id of bfIds) assets.destroyBuffer(id);
    return undefined;
  };
  const regSh = (
    k: 'kernel__viewport_output_feature/001' | 'kernel__viewport_output_feature/002',
    msaa: boolean,
    tag: string,
    depth: boolean,
  ) => {
    const r = assets.registerShaderProgram({
      code: injectDepthTemplate(RENDER_WGSL_ASSETS[k], msaa),
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [hdrFormat],
      ...(depth ? { depthStencil: RC_DEPTH_STENCIL, cullMode: 'none' as const } : {}),
      label: `${FEATURE_VIEWPORT_OUTPUT}.${tag}`,
    });
    if (r.ok) shIds.push(r.value);
    return r;
  };

  const vis = regSh('kernel__viewport_output_feature/001', false, 'vis', false);
  const sph = regSh('kernel__viewport_output_feature/002', false, 'rc-spheres', true);
  if (!vis.ok || !sph.ok) return rollback();
  const visMsaa = regSh('kernel__viewport_output_feature/001', true, 'vis.msaa', false);
  const sphMsaa = regSh('kernel__viewport_output_feature/002', true, 'rc-spheres.msaa', true);
  for (const [fmt, n, tag] of [
    [TEXTURE_FORMAT_RGBA16_FLOAT, 8, 'dummy-f16'],
    [TEXTURE_FORMAT_R32_UINT, 4, 'dummy-u32'],
  ] as const) {
    const r = assets.createTexture(
      {
        width: 1,
        height: 1,
        format: fmt as TextureFormatCode,
        usage: 0x06,
        label: `${FEATURE_VIEWPORT_OUTPUT}.${tag}`,
      },
      new Uint8Array(n),
    );
    if (!r.ok) return rollback();
    txIds.push(r.value);
  }
  const aeInit = new Float32Array(64);
  aeInit[0] = 1;
  aeInit[2] = 0.18;
  for (const [bytes, usage, tag] of [
    [new Uint8Array(aeInit.buffer), 0x48, 'neutral-ae'],
    [new Uint8Array(256), 0x48, 'dummy-rc-params'],
    [new Uint8Array(16).fill(0xff), 0x88, 'dummy-rc-indir'],
    [new Uint8Array(64), 0x88, 'dummy-rc-meta'],
  ] as const) {
    const r = assets.createBuffer(
      { size: bytes.byteLength, usage, label: `${FEATURE_VIEWPORT_OUTPUT}.${tag}` },
      bytes,
    );
    if (!r.ok) return rollback();
    bfIds.push(r.value);
  }
  return {
    vis: vis.value,
    visMsaa: visMsaa.ok ? visMsaa.value : undefined,
    sph: sph.value,
    sphMsaa: sphMsaa.ok ? sphMsaa.value : undefined,
    dummyF16: txIds[0] as TextureId,
    dummyU32: txIds[1] as TextureId,
    neutralAe: bfIds[0] as BufferId,
    dummyRc: bfIds.slice(1, 4) as [BufferId, BufferId, BufferId],
  };
}

function resolveExtraBuffers(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: KernelPipelineTargets,
  owned: OwnedRes,
) {
  const neutralAeImp = builder.importBuffer(
    `${FEATURE_VIEWPORT_OUTPUT}.neutral-ae`,
    () => owned.neutralAe,
  );
  if (!neutralAeImp.ok) return neutralAeImp;
  const aeH = targets.extraBuffers?.[AUTO_EXPOSURE_SLOT] ?? neutralAeImp.value;
  const resolveAe = targets.extraBufferResolvers?.[AUTO_EXPOSURE_SLOT] ?? (() => owned.neutralAe);
  const rcH: KernelGraphBufferHandle[] = [];
  const rcR: (() => BufferId)[] = [];
  for (const [slot, tag, fb] of [
    ['lumenRcParams', 'dummy-rc-params', owned.dummyRc[0]],
    ['lumenRcIndir', 'dummy-rc-indir', owned.dummyRc[1]],
    ['lumenRcMeta', 'dummy-rc-meta', owned.dummyRc[2]],
  ] as const) {
    const h = targets.extraBuffers?.[slot];
    const r = targets.extraBufferResolvers?.[slot];
    if (h && r) {
      rcH.push(h);
      rcR.push(r);
    } else {
      const imp = builder.importBuffer(`${FEATURE_VIEWPORT_OUTPUT}.${tag}`, () => fb);
      if (!imp.ok) return imp;
      rcH.push(imp.value);
      rcR.push(() => fb);
    }
  }
  return ok({
    resolveAe,
    neutralAeH: neutralAeImp.value,
    resolveRc: rcR as [() => BufferId, () => BufferId, () => BufferId],
    bufReads: [...new Set([aeH, ...rcH])],
    sphBufReads: [
      ...new Set([aeH, rcH[0] as KernelGraphBufferHandle, rcH[2] as KernelGraphBufferHandle]),
    ],
  });
}

function resolveExtras(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: KernelPipelineTargets,
  baseReads: readonly KernelGraphTextureRef[],
  owned: OwnedRes,
) {
  const ex = targets.extras;
  const aoH = ex?.lumenHzb ?? ex?.deferredAoWritten ?? ex?.['ssgi-ao'];
  let dummyF16: KernelGraphTextureHandle | undefined;
  const impDummy = (tag: string, format: GPUTextureFormat, id: TextureId) =>
    builder.importTexture(
      `${FEATURE_VIEWPORT_OUTPUT}.${tag}`,
      { format, width: 1, height: 1 },
      () => id as never,
    );
  const f16: KernelGraphTextureHandle[] = [];
  for (const h of [
    ex?.lumenGiHistory,
    ex?.lumenReflHistory,
    ex?.lumenRoughSpec,
    ex?.lumenSpOct,
    ex?.lumenRcSh,
    ex?.lumenRcOct,
    ex?.lumenRcOcc,
    ex?.lumenGiGeom,
    aoH,
  ]) {
    if (h !== undefined) {
      f16.push(h);
      continue;
    }
    if (dummyF16 === undefined) {
      const imp = impDummy('dummy-f16', 'rgba16float', owned.dummyF16);
      if (!imp.ok) return imp;
      dummyF16 = imp.value;
    }
    f16.push(dummyF16);
  }
  const rawVel = ex?.sceneVelocity;
  const velRes =
    rawVel !== undefined && (rawVel.format === 'r32uint' || rawVel.format === 'rg32uint')
      ? ok(rawVel)
      : impDummy('dummy-u32', 'r32uint', owned.dummyU32);
  if (!velRes.ok) return velRes;
  const bufs = resolveExtraBuffers(builder, targets, owned);
  if (!bufs.ok) return bufs;
  const f16_ = f16 as KernelGraphTextureHandle[];
  const reads = [
    ...new Set<KernelGraphTextureRef>([
      ...baseReads,
      ...f16_.filter((_, i) => i !== 5),
      velRes.value,
    ]),
  ];
  const visTex = [
    ...baseReads,
    ...f16_.slice(0, 5),
    velRes.value,
    f16_[7],
    f16_[8],
  ] as KernelGraphTextureRef[];
  return ok({
    f16: f16_,
    visTex,
    aoCh: ex?.lumenHzb !== undefined ? 2 : 0,
    hasRealAo: aoH !== undefined,
    ...bufs.value,
    reads,
  });
}

export class KernelViewportOutputController {
  private mode: ViewportOutputMode = 'lit';
  private installed = false;
  private enabled = false;
  private hasRealScreenAo = false;
  private screenAoChannel = 0;
  private ownedAssets: KernelAssetApi | undefined;
  private owned: OwnedRes | undefined;
  private readonly uboF32 = new Float32Array(48);
  private readonly uboBytes = new Uint8Array(this.uboF32.buffer);
  private readonly sphUboF32 = new Float32Array(28);
  private readonly sphUboBytes = new Uint8Array(this.sphUboF32.buffer);
  private readonly mats = Array.from({ length: 4 }, () => new Float32Array(16));
  private hasPrevVp = false;
  private fp: ViewportOutputFrameParams = DEFAULT_FP;
  constructor(private readonly hdrFormat: GPUTextureFormat) {}
  getMode = (): ViewportOutputMode => this.mode;
  isActive = (): boolean => this.mode !== 'lit';
  setFrameParams(params: ViewportOutputFrameParams): void {
    this.fp = params;
  }
  getInspection(): ViewportOutputInspection {
    if (this.mode === 'lit') return defaultViewportOutputInspection(true);
    const caveats: ViewportOutputCaveat[] =
      this.mode === 'screen-ao' && !this.hasRealScreenAo ? ['screen-ao-disabled'] : [];
    return Object.freeze({
      enabled: true,
      requestedMode: this.mode,
      effectiveMode: this.mode,
      activePath: 'gbuffer-visualizer' as const,
      caveats: Object.freeze(caveats),
    });
  }

  setMode(
    mode: ViewportOutputMode,
    assets: KernelAssetApi & KernelOwnedAssetApi,
    host: ViewportOutputHostAdapter,
  ): ViewportOutputInspection {
    this.mode = mode;
    const want = mode !== 'lit';
    if (want && !this.installed && this.installFeature(assets, host)) {
      this.installed = true;
      this.enabled = true;
    } else if (this.installed && this.enabled !== want) {
      host.setFeatureEnabled(FEATURE_VIEWPORT_OUTPUT, want);
      this.enabled = want;
      if (!want) this.hasPrevVp = false;
    }
    return this.getInspection();
  }

  private packFrameUniforms(frame: KernelStandardPipelineFrame): void {
    const [invVp, invUnjit, clipToPrev, prevUnjit] = this.mats as [
      Float32Array,
      Float32Array,
      Float32Array,
      Float32Array,
    ];
    const currVp = frame.camera.viewProj;
    const unjitVp = frame.camera.unjitteredViewProj ?? currVp;
    kernelMat4Invert(currVp, invVp);
    if (this.hasPrevVp) {
      kernelMat4Invert(unjitVp, invUnjit);
      kernelMat4Multiply(prevUnjit, invUnjit, clipToPrev);
    } else {
      clipToPrev.fill(0);
      clipToPrev[0] = clipToPrev[5] = clipToPrev[10] = clipToPrev[15] = 1;
    }
    prevUnjit.set(unjitVp);
    this.hasPrevVp = true;
    const f = this.fp;
    const u = this.uboF32;
    u.set(invVp, 0);
    u.set(clipToPrev, 16);
    const m = Math.max(0, MODE_ORDER.indexOf(this.mode));
    u.set([m, Math.max(1, f.width), Math.max(1, f.height), f.isOrtho ? 1 : 0], 32);
    u.set(
      [f.near, f.far, 0.08, f.exposure, this.screenAoChannel, this.hasRealScreenAo ? 1 : 0],
      36,
    );
    u.set(frame.camera.position, 42);
  }

  private packSpheresUniforms(frame: KernelStandardPipelineFrame): void {
    const f = this.fp;
    const s = this.sphUboF32;
    s.set(frame.camera.viewProj, 0);
    s.set(frame.camera.position, 16);
    s.set(
      [RC_SPHERE_RADIUS_SCALE, 0, 1, 0, f.near, Math.max(1, f.width), Math.max(1, f.height)],
      19,
    );
    s[26] = f.exposure;
  }

  private installFeature(
    assets: KernelAssetApi & KernelOwnedAssetApi,
    host: ViewportOutputHostAdapter,
  ): boolean {
    const owned = createOwnedRes(assets, this.hdrFormat);
    if (owned === undefined) return false;
    this.ownedAssets = assets;
    this.owned = owned;
    const visMsaa = owned.visMsaa ?? owned.vis;
    const sphMsaa = owned.sphMsaa ?? owned.sph;

    const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
      name: FEATURE_VIEWPORT_OUTPUT,
      stage: 'after-motion-blur',
      after: ['kernel.auto-exposure'],
      enabled: true,
      install: (builder, targets) => {
        const gN = targets.extras?.gbufNormal;
        const gD = targets.extras?.gbufDiffuse;
        const gMr = targets.extras?.gbufMetalRough;
        if (!targets.sceneDepth || !gN || !gD || !gMr) return ok(undefined);
        const src = targets.currentColor ?? targets.sceneColor;
        const depthV = builder.view(targets.sceneDepth, { aspect: 'depth-only' });
        const resolved = resolveExtras(builder, targets, [src, depthV, gN, gD, gMr], owned);
        if (!resolved.ok) return resolved;
        const ex = resolved.value;
        this.hasRealScreenAo = ex.hasRealAo;
        this.screenAoChannel = ex.aoCh;

        const outRes = builder.createTexture(`${FEATURE_VIEWPORT_OUTPUT}.output`, {
          format: this.hdrFormat,
        });
        const rcDepth = builder.createTexture(`${FEATURE_VIEWPORT_OUTPUT}.rc-vis-depth`, {
          format: 'depth32float',
        });
        if (!outRes.ok) return outRes;
        if (!rcDepth.ok) return rcDepth;
        let bgId = 0;
        const passRes = builder.addRasterPass('viewport-output-visualizer', {
          reads: ex.reads,
          bufferReads: ex.bufReads,
          colorAttachments: [
            { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
          ],
          prepare: (frame, res) => {
            this.packFrameUniforms(frame);
            const sl = res.writeUniform(this.uboBytes);
            const b = res.beginBindingSet();
            b.bindUniformSlice(0, sl.offset, sl.length);
            for (let i = 0; i < ex.visTex.length; i++)
              res.bindTexture(b, i + 1, ex.visTex[i] as KernelGraphTextureRef);
            b.bindBuffer(14, ex.resolveAe(), 0);
            for (let i = 0; i < 3; i++)
              b.bindBuffer(15 + i, (ex.resolveRc[i] as () => BufferId)(), 0);
            res.bindTexture(b, 18, ex.f16[6] as KernelGraphTextureHandle);
            bgId = b.finish();
          },
          encode: (pass, frame) => {
            if (bgId !== 0)
              pass.drawFullscreen(
                frame.sampleCount === 4 ? visMsaa : owned.vis,
                bgId as BindingSetId,
              );
          },
        });
        if (!passRes.ok) return passRes;
        let sphBgId = 0;
        const rcOct = ex.f16[5] as KernelGraphTextureHandle;
        const sphPass = builder.addRasterPass('viewport-output-rc-spheres', {
          when: () => this.mode === 'radiance-cache',
          reads: [...new Set<KernelGraphTextureRef>([depthV, rcOct])],
          bufferReads: ex.sphBufReads,
          colorAttachments: [{ target: outRes.value, loadOp: 'load', storeOp: 'store' }],
          depthAttachment: {
            target: rcDepth.value,
            loadOp: 'clear',
            storeOp: 'discard',
            clearDepth: 0.0,
          },
          prepare: (frame, res) => {
            this.packSpheresUniforms(frame);
            const sl = res.writeUniform(this.sphUboBytes);
            const b = res.beginBindingSet();
            b.bindUniformSlice(0, sl.offset, sl.length);
            b.bindBuffer(1, ex.resolveRc[0](), 0);
            b.bindBuffer(2, ex.resolveAe(), 0);
            res.bindTexture(b, 3, depthV);
            b.bindBuffer(4, ex.resolveRc[2](), 0);
            res.bindTexture(b, 5, rcOct);
            sphBgId = b.finish();
          },
          encode: (pass, frame) => {
            if (sphBgId === 0) return;
            pass.setShaderPipeline(frame.sampleCount === 4 ? sphMsaa : owned.sph);
            pass.setBindGroup(0, sphBgId as BindingSetId);
            pass.draw(6, RC_SPARSE_MAX_PROBES, 0, 0);
          },
        });
        if (!sphPass.ok) return sphPass;
        targets.setCurrentColor?.(outRes.value);
        targets.setExtraBuffer?.(AUTO_EXPOSURE_SLOT, ex.neutralAeH, () => owned.neutralAe);
        return ok(undefined);
      },
    };
    if (!host.installKernelFeature(feature).ok) {
      this.dispose();
      return false;
    }
    return true;
  }

  dispose(): void {
    if (this.ownedAssets !== undefined && this.owned !== undefined) {
      const [a, o] = [this.ownedAssets, this.owned];
      for (const s of [o.visMsaa, o.vis, o.sphMsaa, o.sph]) if (s) a.destroyShaderProgram(s);
      a.destroyTexture(o.dummyF16);
      a.destroyTexture(o.dummyU32);
      for (const b of [o.neutralAe, ...o.dummyRc]) a.destroyBuffer(b);
    }
    this.ownedAssets = undefined;
    this.owned = undefined;
    this.mode = 'lit';
    this.installed = this.enabled = this.hasRealScreenAo = this.hasPrevVp = false;
    this.screenAoChannel = 0;
  }
}
