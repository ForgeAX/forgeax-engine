import { composeWgslModules, preprocessWgsl } from '@forgeax/engine-shader';
import { RENDER_CORE_WGSL_ASSETS as RENDER_WGSL_ASSETS } from '@forgeax/engine-shader/internal/render-assets-core';
import {
  applyPassViewportScissor,
  DRAW_FLAG_INSTANCING,
  DRAW_FLAG_SEEDED_DEPTH,
  depthFormatHasStencil,
  encodeClusterLodPairedIndirectDraws,
  forEachUnexcludedQueueRange,
  KERNEL_VERTEX_LAYOUT_SKINNED,
  KERNEL_VERTEX_LAYOUT_STANDARD,
  type KernelStandardPipelineFrame,
  kernelMat4Invert,
  kernelMat4Multiply,
  LAYOUT_FAMILY_SCENE_4BGL,
  PASS_TAG_FORWARD_OPAQUE,
  prepareClusterLodRowSliceBindings,
  SORT_FRONT_TO_BACK,
  SORT_MATERIAL_PSO,
  WGSL_KERNEL_4BGL_GBUFFER_EMISSIVE,
  WGSL_KERNEL_4BGL_GBUFFER_EMISSIVE_SKINNED,
} from '@forgeax/engine-shader/kernel-frame';
import type { RhiCaps, RhiRayQueryCaps } from '@forgeax/engine-types/internal/rhi';
import type {
  KernelAssetApi,
  KernelOwnedAssetApi,
  RenderKernelExecutionTarget,
} from '../contract.js';
import {
  TEXTURE_FORMAT_BGRA8_UNORM,
  TEXTURE_FORMAT_BGRA8_UNORM_SRGB,
  TEXTURE_FORMAT_DEPTH24_PLUS,
  TEXTURE_FORMAT_DEPTH24_PLUS_STENCIL8,
  TEXTURE_FORMAT_DEPTH32_FLOAT,
  TEXTURE_FORMAT_R8_UNORM,
  TEXTURE_FORMAT_R16_FLOAT,
  TEXTURE_FORMAT_R32_FLOAT,
  TEXTURE_FORMAT_R32_UINT,
  TEXTURE_FORMAT_RG8_UNORM,
  TEXTURE_FORMAT_RG11B10_UFLOAT,
  TEXTURE_FORMAT_RG16_FLOAT,
  TEXTURE_FORMAT_RG32_FLOAT,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA8_UNORM_SRGB,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  TEXTURE_FORMAT_RGBA32_FLOAT,
  type TextureFormatCode,
} from '../dynamic-texture.js';
import { type KernelError, ok, type Result } from '../errors.js';
import type { SurfaceCacheDebugWgsl } from '../graph/render-plugin-host.js';
import type {
  KernelGraphBufferHandle,
  KernelGraphTextureHandle,
  KernelGraphTextureRef,
  KernelPipelineTargets,
  KernelRenderFeature,
  KernelRenderGraphBuilderLike,
} from '../graph/types.js';
import type { BindingSetId, BufferId, ShaderProgramId, TextureId } from '../handles.js';
import type { KernelStandardSceneRenderer } from '../pipeline/standard-renderer.js';
import type { Antialias } from './contracts/color-space.js';
import {
  defaultViewportOutputInspection,
  isClusterOrVisibilityViewportMode,
  isViewportOutputMode,
  type ViewportOutputCaveat,
  type ViewportOutputExtension,
  type ViewportOutputInspection,
  type ViewportOutputMode,
  type ViewportOutputResolution,
  type ViewportOutputResolveInput,
  type ViewportOutputTopologyBucket,
} from './contracts/viewport-output-contract.js';
import {
  createClusterVisibilityVisResources,
  destroyClusterVisibilityVisResources,
  installClusterVisibilityVisPass,
} from './viewport-cluster-visibility-vis.js';

const CAM_VIEW_COMP = 'kernel.camera-view-composite';

export type KernelDisplayCameraView = Readonly<Record<'width' | 'height', number>> & {
  readonly textureId: TextureId;
  readonly format: GPUTextureFormat;
  readonly pixelViewport: readonly [number, number, number, number];
};

export class KernelDisplayCameraViews {
  private views: readonly KernelDisplayCameraView[] = [];
  private installed = false;
  private active = false;
  constructor(private readonly renderer: KernelStandardSceneRenderer) {}
  configure(views: readonly KernelDisplayCameraView[] | undefined): Result<void, KernelError> {
    this.active = Boolean(views?.length);
    if (!this.active || !views) return ok(undefined);
    const prev = this.views;
    this.views = views;
    if (
      this.installed &&
      prev.length === views.length &&
      views.every(
        (v, i) =>
          prev[i]?.textureId === v.textureId &&
          prev[i]?.width === v.width &&
          prev[i]?.height === v.height &&
          prev[i]?.format === v.format,
      )
    )
      return ok(undefined);
    this.dispose();
    const res = this.renderer.registerFeature({
      name: CAM_VIEW_COMP,
      stage: 'after-post',
      install: (builder, targets) => {
        const [textures, bindings] = [[] as KernelGraphTextureHandle[], [] as BindingSetId[]];
        for (const [i, v] of views.entries()) {
          const t = builder.importTexture(
            `${CAM_VIEW_COMP}.${i}`,
            { format: v.format, width: v.width, height: v.height },
            () => v.textureId,
          );
          if (!t.ok) return t;
          textures.push(t.value);
        }
        const cp = builder.addRasterPass('camera-view-composite', {
          when: () => this.active,
          reads: textures,
          colorAttachments: [
            {
              target: targets.outputTarget,
              loadOp: 'clear',
              storeOp: 'store',
              clearColor: [0, 0, 0, 1],
            },
          ],
          prepare(frame, res) {
            bindings.length = 0;
            for (const t of textures) {
              const b = res.beginBindingSet();
              res.bindTexture(b, 0, t);
              b.bindSampler(1, frame.postSampler);
              bindings.push(b.finish());
            }
          },
          encode: (pass, frame) => {
            for (const [i, v] of this.views.entries()) {
              const b = bindings[i];
              if (b !== undefined) {
                pass.setViewport(...v.pixelViewport);
                pass.setScissor(...v.pixelViewport);
                pass.drawFullscreen(frame.shaders.presentBlitOutput, b);
              }
            }
          },
        });
        return cp.ok ? ok(undefined) : cp;
      },
    });
    this.installed = res.ok;
    return res;
  }
  dispose(): void {
    if (this.installed) this.renderer.unregisterFeature(CAM_VIEW_COMP);
    this.installed = false;
  }
}

export const FEATURE_VIEWPORT_OUTPUT = 'kernel.viewport-output';
const AUTO_EXPOSURE_SLOT = 'auto-exposure-candidate';
const PASS_ATTACHMENT_ID_VIEWPORT_EMISSIVE = 16;
const RC_SPARSE_MAX_PROBES = 8192;
const RC_SPHERE_RADIUS_SCALE = 0.055;
const SC_VIS_MAX_OBB_CARDS = 4096;
const SC_VIS_MAX_CARD_TEXELS = 2_097_152;
const SC_VIS_DRAW_ARGS_USAGE = 0x18c; // INDIRECT | STORAGE | COPY_DST | COPY_SRC
const SC_VIS_TEXELS_USAGE = 0x88; // STORAGE | COPY_DST
const DEFAULT_FP: ViewportOutputFrameParams = {
  width: 1,
  height: 1,
  near: 0.1,
  far: 1000,
  isOrtho: false,
  exposure: 1,
};

export type KernelViewportFeatureHost = ViewportOutputHostAdapter;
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
  'lit base-color world-normal geometric-normal metallic roughness material-ao screen-ao emissive depth lighting-only overview indirect-gi reflections screen-probes radiance-cache gi-history velocity radiance-cache-surface radiance-cache-atlas dynamic-gi-overview dynamic-gi-performance-overview'.split(
    ' ',
  );

function preprocessDepthVariant(source: string, msaaDepth: boolean): string {
  return preprocessWgsl(source, { defines: { MSAA_DEPTH: msaaDepth } });
}

type OwnedRes = NonNullable<ReturnType<typeof createOwnedRes>>;

const RC_DEPTH_STENCIL = {
  format: 'depth32float' as const,
  depthWriteEnabled: true,
  depthCompare: 'greater-equal' as const,
};

function sc3dModeIndex(mode: ViewportOutputMode): number {
  switch (mode) {
    case 'surface-cache':
      return 0;
    case 'surface-cache-albedo':
      return 1;
    case 'surface-cache-normal':
      return 2;
    case 'surface-cache-emissive':
      return 3;
    case 'surface-cache-direct':
      return 4;
    case 'surface-cache-indirect':
      return 5;
    case 'surface-cache-card-placement':
      return 6;
    default:
      return -1;
  }
}

function registerScGeomShaders(
  assets: KernelAssetApi,
  hdrFormat: GPUTextureFormat,
  shIds: ShaderProgramId[],
  surfaceCacheWgsl: SurfaceCacheDebugWgsl | undefined,
) {
  if (surfaceCacheWgsl === undefined) {
    return {
      scObb: undefined,
      scObbMsaa: undefined,
      scCards3dClear: undefined,
      scCards3dBuild: undefined,
      scCards3dDraw: undefined,
    };
  }
  const scDirectCommon = surfaceCacheWgsl.directCommon;
  const regObb = (msaa: boolean, tag: string) => {
    const r = assets.registerShaderProgram({
      code: composeWgslModules(
        [scDirectCommon, RENDER_WGSL_ASSETS['viewport-output/sc-card-bounds-obb']],
        { defines: { MSAA_DEPTH: msaa } },
      ),
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [hdrFormat],
      primitiveTopology: 'line-list',
      label: `${FEATURE_VIEWPORT_OUTPUT}.${tag}`,
    });
    if (r.ok) shIds.push(r.value);
    return r.ok ? r.value : undefined;
  };
  const c3dBuildCode = composeWgslModules([
    scDirectCommon,
    RENDER_WGSL_ASSETS['viewport-output/sc-card-quads-build'],
  ]);
  const scCards3dClear = assets.registerShaderProgram({
    code: c3dBuildCode,
    computeEntryPoint: 'cs_clear',
    layoutFamilyId: 0,
    label: `${FEATURE_VIEWPORT_OUTPUT}.sc-cards3d-clear`,
  });
  if (scCards3dClear.ok) shIds.push(scCards3dClear.value);
  const scCards3dBuild = assets.registerShaderProgram({
    code: c3dBuildCode,
    computeEntryPoint: 'cs_main',
    layoutFamilyId: 0,
    label: `${FEATURE_VIEWPORT_OUTPUT}.sc-cards3d-build`,
  });
  if (scCards3dBuild.ok) shIds.push(scCards3dBuild.value);
  const c3dDrawCode = composeWgslModules([
    scDirectCommon,
    RENDER_WGSL_ASSETS['viewport-output/sc-card-quads-draw'],
  ]);
  const scCards3dDraw = assets.registerShaderProgram({
    code: c3dDrawCode,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    depthStencil: RC_DEPTH_STENCIL,
    cullMode: 'none',
    label: `${FEATURE_VIEWPORT_OUTPUT}.sc-cards3d-draw`,
  });
  if (scCards3dDraw.ok) shIds.push(scCards3dDraw.value);
  return {
    scObb: regObb(false, 'sc-obb'),
    scObbMsaa: regObb(true, 'sc-obb.msaa'),
    scCards3dClear: scCards3dClear.ok ? scCards3dClear.value : undefined,
    scCards3dBuild: scCards3dBuild.ok ? scCards3dBuild.value : undefined,
    scCards3dDraw: scCards3dDraw.ok ? scCards3dDraw.value : undefined,
  };
}

function createOwnedRes(
  assets: KernelAssetApi,
  hdrFormat: GPUTextureFormat,
  supportsRayQuery = false,
  surfaceCacheWgsl?: SurfaceCacheDebugWgsl,
  buildClusterVisibilityWgsl?: (clusterTriangles?: boolean) => string,
) {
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
    k: 'viewport-output/viewport-output-vis' | 'viewport-output/rc-probe-spheres',
    msaa: boolean,
    tag: string,
    depth: boolean,
  ) => {
    const r = assets.registerShaderProgram({
      code: preprocessDepthVariant(RENDER_WGSL_ASSETS[k], msaa),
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

  const vis = regSh('viewport-output/viewport-output-vis', false, 'vis', false);
  const sph = regSh('viewport-output/rc-probe-spheres', false, 'rc-spheres', true);
  if (!vis.ok || !sph.ok) return rollback();
  const visMsaa = regSh('viewport-output/viewport-output-vis', true, 'vis.msaa', false);
  const sphMsaa = regSh('viewport-output/rc-probe-spheres', true, 'rc-spheres.msaa', true);
  const regEmissive = (skinned: boolean) => {
    const r = assets.registerShaderProgram({
      code: skinned ? WGSL_KERNEL_4BGL_GBUFFER_EMISSIVE_SKINNED : WGSL_KERNEL_4BGL_GBUFFER_EMISSIVE,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
      vertexBufferLayouts: skinned ? KERNEL_VERTEX_LAYOUT_SKINNED : KERNEL_VERTEX_LAYOUT_STANDARD,
      colorTargets: [{ format: 'rgba16float', blendMode: 'none' }],
      depthStencil: {
        format: 'depth32float',
        depthWriteEnabled: false,
        depthCompare: 'greater-equal',
      },
      sampleCount: 1,
      label: `${FEATURE_VIEWPORT_OUTPUT}.emissive-gbuffer${skinned ? '-skinned' : ''}`,
    });
    if (r.ok) shIds.push(r.value);
    return r.ok ? r.value : undefined;
  };
  const emissiveGbuf = regEmissive(false);
  const emissiveGbufSkinned = regEmissive(true);
  const scAtlas = assets.registerShaderProgram({
    code: RENDER_WGSL_ASSETS['viewport-output/sc-atlas-vis'],
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${FEATURE_VIEWPORT_OUTPUT}.sc-atlas`,
  });
  if (scAtlas.ok) shIds.push(scAtlas.value);
  const sc3d =
    supportsRayQuery && surfaceCacheWgsl?.cards3dVis !== undefined
      ? assets.registerShaderProgram({
          code: composeWgslModules([surfaceCacheWgsl.cards3dVis, surfaceCacheWgsl.common]),
          vertexEntryPoint: 'vs_main',
          fragmentEntryPoint: 'fs_main_masked',
          layoutFamilyId: 0,
          colorFormats: [hdrFormat],
          label: `${FEATURE_VIEWPORT_OUTPUT}.sc-3d`,
        })
      : undefined;
  if (sc3d?.ok) shIds.push(sc3d.value);
  const scGeom = registerScGeomShaders(assets, hdrFormat, shIds, surfaceCacheWgsl);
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
    // UNIFORM (0x40) | COPY_DST (0x08) | COPY_SRC (0x04): TemporalUpscaler's `temporal-upscaler-opaque-exposure-sync`
    // copies the leading exposure float via CopyBufferToBuffer when viewport debug modes
    // substitute `neutral-ae` into `auto-exposure-candidate`.
    [new Uint8Array(aeInit.buffer), 0x4c, 'neutral-ae'],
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
  const scDrawArgsInit = new Uint32Array([6, 0, 0, 0]);
  const scCardDrawArgs = assets.createBuffer(
    {
      size: 16,
      usage: SC_VIS_DRAW_ARGS_USAGE,
      label: `${FEATURE_VIEWPORT_OUTPUT}.sc-cards3d-args`,
    },
    new Uint8Array(scDrawArgsInit.buffer),
  );
  if (!scCardDrawArgs.ok) return rollback();
  bfIds.push(scCardDrawArgs.value);
  const scCardVisTexels = assets.createBuffer({
    size: SC_VIS_MAX_CARD_TEXELS * 4,
    usage: SC_VIS_TEXELS_USAGE,
    label: `${FEATURE_VIEWPORT_OUTPUT}.sc-cards3d-texels`,
  });
  if (!scCardVisTexels.ok) return rollback();
  bfIds.push(scCardVisTexels.value);
  const cvOwned =
    buildClusterVisibilityWgsl !== undefined
      ? createClusterVisibilityVisResources(
          assets,
          hdrFormat,
          FEATURE_VIEWPORT_OUTPUT,
          buildClusterVisibilityWgsl,
        )
      : undefined;
  if (buildClusterVisibilityWgsl !== undefined && cvOwned === undefined) return rollback();
  return {
    cvOwned,
    vis: vis.value,
    visMsaa: visMsaa.ok ? visMsaa.value : undefined,
    sph: sph.value,
    sphMsaa: sphMsaa.ok ? sphMsaa.value : undefined,
    emissiveGbuf,
    emissiveGbufSkinned,
    scAtlas: scAtlas.ok ? scAtlas.value : undefined,
    sc3d: sc3d?.ok ? sc3d.value : undefined,
    ...scGeom,
    dummyF16: txIds[0] as TextureId,
    dummyU32: txIds[1] as TextureId,
    neutralAe: bfIds[0] as BufferId,
    dummyRc: bfIds.slice(1, 4) as [BufferId, BufferId, BufferId],
    scCardDrawArgs: scCardDrawArgs.value,
    scCardVisTexels: scCardVisTexels.value,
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
    ['dynamicGiRcParams', 'dummy-rc-params', owned.dummyRc[0]],
    ['dynamicGiRcIndir', 'dummy-rc-indir', owned.dummyRc[1]],
    ['dynamicGiRcMeta', 'dummy-rc-meta', owned.dummyRc[2]],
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
    aeH,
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
  const aoH = ex?.dynamicGiHzb ?? ex?.deferredAoWritten ?? ex?.['ssgi-ao'];
  const isReflActive = targets.extraMeta?.dynamicGiReflectionsActive as (() => boolean) | undefined;
  const getSpDownsampleFactor = targets.extraMeta?.dynamicGiSpDownsampleFactor as
    | (() => number)
    | undefined;
  let dummyF16: KernelGraphTextureHandle | undefined;
  const impDummy = (tag: string, format: GPUTextureFormat, id: TextureId) =>
    builder.importTexture(
      `${FEATURE_VIEWPORT_OUTPUT}.${tag}`,
      { format, width: 1, height: 1 },
      () => id as never,
    );
  const ensureDummyF16 = () => {
    if (dummyF16 !== undefined) return ok(dummyF16);
    const imp = impDummy('dummy-f16', 'rgba16float', owned.dummyF16);
    if (!imp.ok) return imp;
    dummyF16 = imp.value;
    return ok(dummyF16);
  };
  const f16: KernelGraphTextureHandle[] = [];
  for (const h of [
    ex?.dynamicGiGiHistory,
    ex?.dynamicGiReflHistory,
    ex?.dynamicGiRoughSpec,
    ex?.dynamicGiSpOct,
    ex?.dynamicGiRcSh,
    ex?.dynamicGiRcOct,
    ex?.dynamicGiRcOcc,
    ex?.dynamicGiGiGeom,
    aoH,
  ]) {
    if (h !== undefined) {
      f16.push(h);
      continue;
    }
    const dRes = ensureDummyF16();
    if (!dRes.ok) return dRes;
    f16.push(dRes.value);
  }
  const dRes = ensureDummyF16();
  if (!dRes.ok) return dRes;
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
    dummyF16,
    isReflActive,
    getSpDownsampleFactor,
    aoCh: ex?.dynamicGiHzb !== undefined ? 2 : 0,
    hasRealAo: aoH !== undefined,
    ...bufs.value,
    reads,
  });
}

function addSurfaceCacheCardGeomPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  outHandle: KernelGraphTextureHandle,
  depthV: KernelGraphTextureRef,
  rcDepth: KernelGraphTextureHandle,
  aeH: KernelGraphBufferHandle,
  resolveAe: () => BufferId,
  owned: OwnedRes,
  getMode: () => ViewportOutputMode,
  getFp: () => ViewportOutputFrameParams,
  scUboF32: Float32Array,
  scUboBytes: Uint8Array,
): Result<void, KernelError> {
  if (owned.scObb !== undefined) {
    const obbShader = owned.scObb;
    const obbMsaaShader = owned.scObbMsaa ?? obbShader;
    let obbBgId = 0;
    const obbPass = builder.addRasterPass('viewport-output-sc-obb', {
      when: () => getMode() === 'surface-cache-card-placement',
      reads: [depthV],
      colorAttachments: [{ target: outHandle, loadOp: 'load', storeOp: 'store' }],
      prepare: (frame, res) => {
        const fp = getFp();
        scUboF32.set(frame.camera.viewProj, 0);
        scUboF32.set(
          [frame.camera.position[0], frame.camera.position[1], frame.camera.position[2], 0],
          16,
        );
        scUboF32.set([Math.max(1, fp.width), Math.max(1, fp.height), 0, 0], 20);
        const sl = res.writeUniform(scUboBytes);
        const b = res.beginBindingSet();
        b.bindUniformSlice(0, sl.offset, sl.length);
        b.bindSceneScParams(1);
        b.bindSceneScCards(2);
        res.bindTexture(b, 3, depthV);
        obbBgId = b.finish();
      },
      encode: (pass, frame) => {
        if (obbBgId === 0) return;
        pass.setShaderPipeline(frame.sampleCount === 4 ? obbMsaaShader : obbShader);
        pass.setBindGroup(0, obbBgId as BindingSetId);
        pass.draw(24, SC_VIS_MAX_OBB_CARDS, 0, 0);
      },
    });
    if (!obbPass.ok) return obbPass;
  }

  if (
    owned.scCards3dClear !== undefined &&
    owned.scCards3dBuild !== undefined &&
    owned.scCards3dDraw !== undefined
  ) {
    const drawArgsH = builder.importBuffer(
      `${FEATURE_VIEWPORT_OUTPUT}.sc-cards3d-args`,
      () => owned.scCardDrawArgs,
    );
    if (!drawArgsH.ok) return drawArgsH;
    const visTexelsH = builder.importBuffer(
      `${FEATURE_VIEWPORT_OUTPUT}.sc-cards3d-texels`,
      () => owned.scCardVisTexels,
    );
    if (!visTexelsH.ok) return visTexelsH;

    const clearShader = owned.scCards3dClear;
    const buildShader = owned.scCards3dBuild;
    const drawShader = owned.scCards3dDraw;
    let clearBgId = 0;
    let buildBgId = 0;
    let drawBgId = 0;

    const clearPass = builder.addComputePass('viewport-output-sc-cards3d-clear', {
      when: () => getMode() === 'surface-cache-cards-3d',
      bufferWrites: [drawArgsH.value],
      prepare: (_frame, res) => {
        const b = res.beginBindingSet();
        b.bindBuffer(0, owned.scCardDrawArgs, 0);
        clearBgId = b.finish();
      },
      encode: (pass) => {
        if (clearBgId !== 0) pass.dispatch(clearShader, clearBgId as BindingSetId, 0, 0, 1, 1, 1);
      },
    });
    if (!clearPass.ok) return clearPass;

    const buildPass = builder.addComputePass('viewport-output-sc-cards3d-build', {
      when: () => getMode() === 'surface-cache-cards-3d',
      bufferWrites: [drawArgsH.value, visTexelsH.value],
      prepare: (frame, res) => {
        const fp = getFp();
        scUboF32.set(frame.camera.viewProj, 0);
        scUboF32.set(
          [
            frame.camera.position[0],
            frame.camera.position[1],
            frame.camera.position[2],
            Math.max(1e-4, fp.exposure),
          ],
          16,
        );
        scUboF32.set([Math.max(1, fp.width), Math.max(1, fp.height), 0, 0], 20);
        const sl = res.writeUniform(scUboBytes);
        const b = res.beginBindingSet();
        b.bindBuffer(0, owned.scCardDrawArgs, 0);
        b.bindUniformSlice(1, sl.offset, sl.length);
        b.bindSceneScParams(2);
        b.bindSceneScCards(3);
        b.bindSceneScCardPages(4);
        b.bindSceneScDepthAtlas(5);
        b.bindSceneScNormalAtlas(6);
        b.bindBuffer(7, owned.scCardVisTexels, 0);
        buildBgId = b.finish();
      },
      encode: (pass) => {
        if (buildBgId !== 0)
          pass.dispatch(buildShader, buildBgId as BindingSetId, 0, 0, 16, 16, 64);
      },
    });
    if (!buildPass.ok) return buildPass;

    const drawPass = builder.addRasterPass('viewport-output-sc-cards3d-draw', {
      when: () => getMode() === 'surface-cache-cards-3d',
      bufferReads: [...new Set([drawArgsH.value, visTexelsH.value, aeH])],
      colorAttachments: [
        { target: outHandle, loadOp: 'clear', storeOp: 'store', clearColor: [0.04, 0.06, 0.1, 1] },
      ],
      depthAttachment: {
        target: rcDepth,
        loadOp: 'clear',
        storeOp: 'discard',
        clearDepth: 0.0,
      },
      prepare: (frame, res) => {
        const fp = getFp();
        scUboF32.set(frame.camera.viewProj, 0);
        scUboF32.set(
          [
            frame.camera.position[0],
            frame.camera.position[1],
            frame.camera.position[2],
            Math.max(1e-4, fp.exposure),
          ],
          16,
        );
        scUboF32.set([Math.max(1, fp.width), Math.max(1, fp.height), 0, 0], 20);
        const sl = res.writeUniform(scUboBytes);
        const b = res.beginBindingSet();
        b.bindUniformSlice(0, sl.offset, sl.length);
        b.bindSceneScParams(1);
        b.bindSceneScCards(2);
        b.bindSceneScCardPages(3);
        b.bindBuffer(4, owned.scCardVisTexels, 0);
        b.bindSceneScDepthAtlas(5);
        b.bindSceneScNormalAtlas(6);
        b.bindSceneScFinalAtlas(7);
        b.bindBuffer(8, resolveAe(), 0);
        drawBgId = b.finish();
      },
      encode: (pass) => {
        if (drawBgId === 0) return;
        pass.setShaderPipeline(drawShader);
        pass.setBindGroup(0, drawBgId as BindingSetId);
        pass.drawIndirect(owned.scCardDrawArgs, 0);
      },
    });
    if (!drawPass.ok) return drawPass;
  }
  return ok(undefined);
}

function addSurfaceCacheVisPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  outHandle: KernelGraphTextureHandle,
  depthV: KernelGraphTextureRef,
  rcDepth: KernelGraphTextureHandle,
  aeH: KernelGraphBufferHandle,
  resolveAe: () => BufferId,
  owned: OwnedRes,
  getMode: () => ViewportOutputMode,
  getFp: () => ViewportOutputFrameParams,
  invVpScratch: Float32Array,
  scUboF32: Float32Array,
  scUboBytes: Uint8Array,
  scAtlasUboF32: Float32Array,
  scAtlasUboBytes: Uint8Array,
): Result<void, KernelError> {
  if (owned.scAtlas !== undefined) {
    const scAtlasShader = owned.scAtlas;
    let scAtlasBgId = 0;
    const scAtlasPass = builder.addRasterPass('viewport-output-sc-atlas', {
      when: () => getMode() === 'surface-cache-atlas',
      colorAttachments: [{ target: outHandle, loadOp: 'load', storeOp: 'store' }],
      prepare: (_frame, res) => {
        const fp = getFp();
        scAtlasUboF32.set([
          Math.max(1e-4, fp.exposure),
          Math.max(1, fp.width),
          Math.max(1, fp.height),
          0,
        ]);
        const sl = res.writeUniform(scAtlasUboBytes);
        const b = res.beginBindingSet();
        b.bindUniformSlice(0, sl.offset, sl.length);
        b.bindSceneScParams(1);
        b.bindSceneScDepthAtlas(2);
        b.bindSceneScAlbedoAtlas(3);
        b.bindSceneScNormalAtlas(4);
        b.bindSceneScEmissiveAtlas(5);
        b.bindSceneScDirectAtlas(6);
        b.bindSceneScFinalAtlas(7);
        scAtlasBgId = b.finish();
      },
      encode: (pass) => {
        if (scAtlasBgId !== 0) pass.drawFullscreen(scAtlasShader, scAtlasBgId as BindingSetId);
      },
    });
    if (!scAtlasPass.ok) return scAtlasPass;
  }
  if (owned.sc3d !== undefined) {
    const sc3dShader = owned.sc3d;
    let sc3dBgId = 0;
    const sc3dPass = builder.addRasterPass('viewport-output-sc-3d', {
      when: () => sc3dModeIndex(getMode()) >= 0,
      colorAttachments: [{ target: outHandle, loadOp: 'load', storeOp: 'store' }],
      prepare: (frame, res) => {
        const fp = getFp();
        kernelMat4Invert(frame.camera.viewProj, invVpScratch);
        scUboF32.set(invVpScratch, 0);
        scUboF32.set(
          [
            frame.camera.position[0],
            frame.camera.position[1],
            frame.camera.position[2],
            sc3dModeIndex(getMode()),
          ],
          16,
        );
        scUboF32.set(
          [Math.max(1e-4, fp.exposure), Math.max(1, fp.width), Math.max(1, fp.height), 0],
          20,
        );
        const sl = res.writeUniform(scUboBytes);
        const b = res.beginBindingSet();
        b.bindUniformSlice(0, sl.offset, sl.length);
        b.bindSceneScParams(1);
        b.bindSceneTlas(2);
        b.bindSceneRtInstances(3);
        b.bindSceneRtTriangles(4);
        b.bindSceneScMeshCards(5);
        b.bindSceneScCards(6);
        b.bindSceneScPageTable(7);
        b.bindSceneScDepthAtlas(8);
        b.bindSceneScAlbedoAtlas(9);
        b.bindSceneScNormalAtlas(10);
        b.bindSceneScEmissiveAtlas(11);
        b.bindSceneScDirectAtlas(12);
        b.bindSceneScFinalAtlas(13);
        b.bindSceneScIndirectAtlas(14);
        b.bindSceneRtTexTable(15);
        b.bindSampler(16, frame.defaultMaterialSampler);
        b.bindSceneFarFieldTlas(17);
        b.bindSceneFarFieldRtInstances(18);
        sc3dBgId = b.finish();
      },
      encode: (pass) => {
        if (sc3dBgId !== 0) pass.drawFullscreen(sc3dShader, sc3dBgId as BindingSetId);
      },
    });
    if (!sc3dPass.ok) return sc3dPass;
  }
  return addSurfaceCacheCardGeomPasses(
    builder,
    outHandle,
    depthV,
    rcDepth,
    aeH,
    resolveAe,
    owned,
    getMode,
    getFp,
    scUboF32,
    scUboBytes,
  );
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
  private readonly neutralAeF32 = new Float32Array([1, 0, 0.18, 0]);
  private readonly neutralAeBytes = new Uint8Array(this.neutralAeF32.buffer);
  private lastNeutralAePreExp = 1.0;
  private readonly sphUboF32 = new Float32Array(28);
  private readonly sphUboBytes = new Uint8Array(this.sphUboF32.buffer);
  private readonly scUboF32 = new Float32Array(24);
  private readonly scUboBytes = new Uint8Array(this.scUboF32.buffer);
  private readonly scAtlasUboF32 = new Float32Array(4);
  private readonly scAtlasUboBytes = new Uint8Array(this.scAtlasUboF32.buffer);
  private readonly mats = Array.from({ length: 4 }, () => new Float32Array(16));
  private hasPrevVp = false;
  private fp: ViewportOutputFrameParams = DEFAULT_FP;
  private getSpDownsampleFactor: (() => number) | undefined;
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
    supportsRayQuery = false,
    surfaceCacheWgsl?: SurfaceCacheDebugWgsl,
    buildClusterVisibilityWgsl?: (clusterTriangles?: boolean) => string,
  ): ViewportOutputInspection {
    this.mode = mode;
    const want = mode !== 'lit';
    if (
      want &&
      !this.installed &&
      this.installFeature(
        assets,
        host,
        supportsRayQuery,
        surfaceCacheWgsl,
        buildClusterVisibilityWgsl,
      )
    ) {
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
    u[45] =
      frame.oneOverPreExposure !== undefined &&
      Number.isFinite(frame.oneOverPreExposure) &&
      frame.oneOverPreExposure > 0
        ? frame.oneOverPreExposure
        : 1.0;
    const rawSpDs = this.getSpDownsampleFactor?.();
    u[46] = rawSpDs !== undefined && Number.isFinite(rawSpDs) && rawSpDs > 0 ? rawSpDs : 16;
    u[47] = 0;
    const preExp =
      frame.preExposure !== undefined && Number.isFinite(frame.preExposure) && frame.preExposure > 0
        ? frame.preExposure
        : 1.0;
    if (
      this.ownedAssets !== undefined &&
      this.owned !== undefined &&
      preExp !== this.lastNeutralAePreExp
    ) {
      this.neutralAeF32[0] = preExp;
      this.ownedAssets.writeBuffer(this.owned.neutralAe, 0, this.neutralAeBytes);
      this.lastNeutralAePreExp = preExp;
    }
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

  private installStandaloneClusterVisibilityPass(
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    targets: KernelPipelineTargets,
    owned: OwnedRes,
  ): Result<void, KernelError> {
    if (!isClusterOrVisibilityViewportMode(this.mode) || owned.cvOwned === undefined) {
      return ok(undefined);
    }
    const cvOut = builder.createTexture(`${FEATURE_VIEWPORT_OUTPUT}.output`, {
      format: this.hdrFormat,
    });
    if (!cvOut.ok) return cvOut;
    return installClusterVisibilityVisPass({
      builder,
      targets,
      outHandle: cvOut.value,
      cvOwned: owned.cvOwned,
      featureName: FEATURE_VIEWPORT_OUTPUT,
      getMode: () => this.mode,
      getExposureAndPlanes: () => this.fp,
      standaloneNeutralAe: { slot: AUTO_EXPOSURE_SLOT, buffer: owned.neutralAe },
    });
  }

  private installFeature(
    assets: KernelAssetApi & KernelOwnedAssetApi,
    host: ViewportOutputHostAdapter,
    supportsRayQuery = false,
    surfaceCacheWgsl?: SurfaceCacheDebugWgsl,
    buildClusterVisibilityWgsl?: (clusterTriangles?: boolean) => string,
  ): boolean {
    const owned = createOwnedRes(
      assets,
      this.hdrFormat,
      supportsRayQuery,
      surfaceCacheWgsl,
      buildClusterVisibilityWgsl,
    );
    if (owned === undefined) return false;
    this.ownedAssets = assets;
    this.owned = owned;
    const visMsaa = owned.visMsaa ?? owned.vis;
    const sphMsaa = owned.sphMsaa ?? owned.sph;
    const resolveEmissiveTextureSize = (targets: {
      readonly sceneExtent?: { readonly width: number; readonly height: number };
      readonly sceneScale?: number;
    }) =>
      targets.sceneExtent !== undefined
        ? { width: targets.sceneExtent.width, height: targets.sceneExtent.height }
        : targets.sceneScale !== undefined
          ? { scale: targets.sceneScale }
          : {};

    const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
      name: FEATURE_VIEWPORT_OUTPUT,
      stage: 'after-motion-blur',
      after: ['kernel.auto-exposure'],
      enabled: true,
      install: (builder, targets) => {
        if (!targets.sceneDepth) return ok(undefined);
        const gN = targets.extras?.gbufNormal;
        const gD = targets.extras?.gbufDiffuse;
        const gMr = targets.extras?.gbufMetalRough;
        if (!gN || !gD || !gMr) {
          return this.installStandaloneClusterVisibilityPass(builder, targets, owned);
        }
        const src = targets.currentColor ?? targets.sceneColor;
        const depthV = builder.view(targets.sceneDepth, { aspect: 'depth-only' });
        const resolved = resolveExtras(builder, targets, [src, depthV, gN, gD, gMr], owned);
        if (!resolved.ok) return resolved;
        const ex = resolved.value;
        this.hasRealScreenAo = ex.hasRealAo;
        this.screenAoChannel = ex.aoCh;
        this.getSpDownsampleFactor = ex.getSpDownsampleFactor;

        const outRes = builder.createTexture(`${FEATURE_VIEWPORT_OUTPUT}.output`, {
          format: this.hdrFormat,
        });
        const rcDepth = builder.createTexture(`${FEATURE_VIEWPORT_OUTPUT}.rc-vis-depth`, {
          format: 'depth32float',
        });
        const emissiveSizeDesc = resolveEmissiveTextureSize(targets);
        const emissiveTex = builder.createTexture(`${FEATURE_VIEWPORT_OUTPUT}.emissive`, {
          format: 'rgba16float',
          ...emissiveSizeDesc,
        });
        if (!outRes.ok) return outRes;
        if (!rcDepth.ok) return rcDepth;
        if (!emissiveTex.ok) return emissiveTex;
        const wantsEmissivePass = () => this.mode === 'emissive' || this.mode === 'overview';
        const depthHasStencil = depthFormatHasStencil(targets.sceneDepth.format);
        const emissiveClusterRows: BindingSetId[] = [];
        const emissivePassRes = builder.addRasterPass('viewport-output-emissive-gbuffer', {
          when: (frame) => !frame.compositeOnly && frame.sampleCount !== 4 && wantsEmissivePass(),
          colorAttachments: [
            {
              target: emissiveTex.value,
              loadOp: 'clear',
              storeOp: 'store',
              clearColor: [0, 0, 0, 0],
            },
          ],
          depthAttachment: {
            target: targets.sceneDepth,
            loadOp: 'load',
            storeOp: 'store',
            ...(depthHasStencil
              ? { stencilLoadOp: 'load' as const, stencilStoreOp: 'store' as const }
              : {}),
          },
          prepare: (frame, res) => {
            prepareClusterLodRowSliceBindings(
              res,
              frame.clusterLodMainPlan?.draws,
              emissiveClusterRows,
            );
          },
          encode: (pass, frame) => {
            if (
              !frame.supportsScene4Bgl ||
              frame.skipScene4BglDraw ||
              owned.emissiveGbuf === undefined
            )
              return;
            applyPassViewportScissor(pass, frame);
            const mask = frame.camera.cullMask ?? 0xffff_ffff;
            const drawFlags = DRAW_FLAG_INSTANCING | DRAW_FLAG_SEEDED_DEPTH;
            const customQueues = frame.customGBufferQueues ?? [];
            const emitBand = (
              minQ: number,
              maxQ: number,
              overrideShader: ShaderProgramId,
              sortMode: typeof SORT_FRONT_TO_BACK | typeof SORT_MATERIAL_PSO,
            ) => {
              forEachUnexcludedQueueRange(
                minQ,
                maxQ,
                customQueues,
                () => true,
                (qMin, qMax) => {
                  pass.drawRenderers({
                    cullId: frame.mainCullId,
                    passTag: PASS_TAG_FORWARD_OPAQUE,
                    sortMode,
                    drawFlags,
                    queueMin: qMin,
                    queueMax: qMax,
                    layerMask: mask,
                    viewUniformOffset: frame.viewUniformOffset,
                    viewUniformLength: frame.viewUniformLength,
                    overrideShader,
                    passAttachmentId: PASS_ATTACHMENT_ID_VIEWPORT_EMISSIVE,
                  });
                },
              );
            };
            emitBand(0, 2450, owned.emissiveGbuf, SORT_FRONT_TO_BACK);
            emitBand(2491, 2500, owned.emissiveGbuf, SORT_MATERIAL_PSO);
            if (frame.skinnedObjectCount > 0 && owned.emissiveGbufSkinned !== undefined) {
              emitBand(2451, 2490, owned.emissiveGbufSkinned, SORT_MATERIAL_PSO);
            }
            if (emissiveClusterRows.length > 0) {
              encodeClusterLodPairedIndirectDraws(
                pass,
                frame.clusterLodMainPlan?.draws,
                emissiveClusterRows,
                {
                  consumer: 'gbuffer',
                  viewUniformOffset: frame.viewUniformOffset,
                  extraBindings: 0,
                  passAttachmentId: PASS_ATTACHMENT_ID_VIEWPORT_EMISSIVE,
                  seededDepth: true,
                  overrideShader: owned.emissiveGbuf,
                },
              );
            }
          },
        });
        if (!emissivePassRes.ok) return emissivePassRes;
        let bgId = 0;
        const passRes = builder.addRasterPass('viewport-output-visualizer', {
          when: () => !isClusterOrVisibilityViewportMode(this.mode),
          reads: [...new Set<KernelGraphTextureRef>([...ex.reads, emissiveTex.value])],
          bufferReads: ex.bufReads,
          colorAttachments: [
            { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
          ],
          prepare: (frame, res) => {
            this.packFrameUniforms(frame);
            const sl = res.writeUniform(this.uboBytes);
            const b = res.beginBindingSet();
            b.bindUniformSlice(0, sl.offset, sl.length);
            const reflActive = ex.isReflActive === undefined || ex.isReflActive();
            for (let i = 0; i < ex.visTex.length; i++) {
              const texRef =
                i === 6 && !reflActive && ex.dummyF16 !== undefined
                  ? ex.dummyF16
                  : (ex.visTex[i] as KernelGraphTextureRef);
              res.bindTexture(b, i + 1, texRef);
            }
            b.bindBuffer(14, ex.resolveAe(), 0);
            for (let i = 0; i < 3; i++)
              b.bindBuffer(15 + i, (ex.resolveRc[i] as () => BufferId)(), 0);
            res.bindTexture(b, 18, ex.f16[6] as KernelGraphTextureHandle);
            const emissiveRef =
              frame.sampleCount !== 4 && wantsEmissivePass()
                ? emissiveTex.value
                : (ex.dummyF16 ?? emissiveTex.value);
            res.bindTexture(b, 19, emissiveRef);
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
        if (owned.cvOwned !== undefined) {
          const cvPass = installClusterVisibilityVisPass({
            builder,
            targets,
            outHandle: outRes.value,
            cvOwned: owned.cvOwned,
            featureName: FEATURE_VIEWPORT_OUTPUT,
            getMode: () => this.mode,
            getExposureAndPlanes: () => this.fp,
          });
          if (!cvPass.ok) return cvPass;
        }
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
        if (targets.extraMeta?.dynamicGiSurfaceCacheEnabled === true) {
          const scRes = addSurfaceCacheVisPasses(
            builder,
            outRes.value,
            depthV,
            rcDepth.value,
            ex.aeH,
            ex.resolveAe,
            owned,
            () => this.mode,
            () => this.fp,
            this.mats[0] as Float32Array,
            this.scUboF32,
            this.scUboBytes,
            this.scAtlasUboF32,
            this.scAtlasUboBytes,
          );
          if (!scRes.ok) return scRes;
        }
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
      for (const s of [
        o.visMsaa,
        o.vis,
        o.sphMsaa,
        o.sph,
        o.emissiveGbuf,
        o.emissiveGbufSkinned,
        o.scAtlas,
        o.sc3d,
        o.scObbMsaa,
        o.scObb,
        o.scCards3dClear,
        o.scCards3dBuild,
        o.scCards3dDraw,
      ])
        if (s) a.destroyShaderProgram(s);
      if (o.cvOwned !== undefined) destroyClusterVisibilityVisResources(a, o.cvOwned);
      a.destroyTexture(o.dummyF16);
      a.destroyTexture(o.dummyU32);
      for (const b of [o.neutralAe, ...o.dummyRc, o.scCardDrawArgs, o.scCardVisTexels])
        a.destroyBuffer(b);
    }
    this.ownedAssets = undefined;
    this.owned = undefined;
    this.mode = 'lit';
    this.installed = this.enabled = this.hasRealScreenAo = this.hasPrevVp = false;
    this.screenAoChannel = 0;
    this.lastNeutralAePreExp = 1.0;
  }
}

export function isMultisampleAntialias(value: string | undefined): value is 'msaa' | 'msaa-fxaa' {
  return value === 'msaa' || value === 'msaa-fxaa';
}

export function isTemporalAntialias(
  value: Antialias | undefined,
): value is 'taa' | 'temporal-upscaler' {
  return value === 'taa' || value === 'temporal-upscaler';
}

function isSurfaceCacheViewportMode(mode: ViewportOutputMode): boolean {
  switch (mode) {
    case 'surface-cache':
    case 'surface-cache-direct':
    case 'surface-cache-indirect':
    case 'surface-cache-albedo':
    case 'surface-cache-normal':
    case 'surface-cache-emissive':
    case 'surface-cache-card-placement':
    case 'surface-cache-cards-3d':
    case 'surface-cache-atlas':
      return true;
    default:
      return false;
  }
}

function topologyBucketForMode(mode: ViewportOutputMode): ViewportOutputTopologyBucket | undefined {
  if (isSurfaceCacheViewportMode(mode)) return 'lighting-only';
  const modeStr = mode as string;
  if (modeStr === 'dynamic-gi-overview') return 'overview';
  if (modeStr === 'dynamic-gi-performance-overview') return 'lighting-only';
  switch (mode) {
    case 'lit':
      return undefined;
    case 'screen-ao':
      return 'surface-with-ao';
    case 'lighting-only':
    case 'indirect-gi':
    case 'reflections':
    case 'screen-probes':
    case 'radiance-cache':
    case 'radiance-cache-surface':
    case 'radiance-cache-atlas':
    case 'gi-history':
      return 'lighting-only';
    case 'overview':
    case 'visibility-overview':
    case 'cluster-lod-overview':
      return 'overview';
    default:
      return 'surface-only';
  }
}

function supportsDeferredGbuffer(
  caps: ViewportOutputResolveInput['deviceCaps'],
  maxColorAttachmentBytesPerSample: number,
): boolean {
  return (
    caps.storageBuffer && caps.maxColorAttachments >= 4 && maxColorAttachmentBytesPerSample >= 32
  );
}

/**
 * Create a self-contained viewport debug-visualization extension.
 */
export function createViewportOutputExtension(
  initialMode: ViewportOutputMode = 'lit',
): ViewportOutputExtension {
  let currentMode: ViewportOutputMode = isViewportOutputMode(initialMode) ? initialMode : 'lit';

  return {
    kind: 'viewport-output-extension/1',
    getMode(): ViewportOutputMode {
      return currentMode;
    },
    setMode(mode: ViewportOutputMode): void {
      if (!isViewportOutputMode(mode)) {
        throw new RangeError(`Unsupported viewport output mode: ${String(mode)}`);
      }
      currentMode = mode;
    },
    resolveView(input: ViewportOutputResolveInput): ViewportOutputResolution {
      if (currentMode === 'lit') {
        return {
          enabled: true,
          requestedMode: 'lit',
          effectiveMode: 'lit',
          activePath: 'native',
          caveats: [],
          suspendMsaa: false,
          suspendTemporalAa: false,
        };
      }

      const deferredCapable = supportsDeferredGbuffer(
        input.deviceCaps,
        input.deviceLimits.maxColorAttachmentBytesPerSample,
      );
      if (!deferredCapable) {
        return {
          enabled: true,
          requestedMode: currentMode,
          effectiveMode: 'lit',
          activePath: 'unavailable',
          unavailableReason: 'device-lacks-gbuffer',
          caveats: [],
          suspendMsaa: false,
          suspendTemporalAa: false,
        };
      }

      const caveats: ViewportOutputCaveat[] = ['forward-only-omitted'];
      const suspendMsaa = isMultisampleAntialias(input.antialias);
      if (suspendMsaa) caveats.push('msaa-suspended-for-gbuffer');
      if (currentMode === 'roughness' || currentMode === 'overview') {
        caveats.push('roughness-includes-specular-aa');
      }
      if (
        (currentMode === 'screen-ao' || currentMode === 'overview') &&
        !input.ambientOcclusionEnabled
      ) {
        caveats.push('screen-ao-disabled');
      }
      if (
        currentMode === 'geometric-normal' &&
        input.compactGbuffer &&
        !input.hasReceiverGeometry
      ) {
        caveats.push('geometric-normal-unavailable-in-compact-gbuffer');
      }
      return {
        enabled: true,
        requestedMode: currentMode,
        effectiveMode: currentMode,
        activePath: 'gbuffer-visualizer',
        topologyBucket: topologyBucketForMode(currentMode),
        caveats,
        suspendMsaa,
        suspendTemporalAa: isTemporalAntialias(input.antialias),
      };
    },
  };
}

const FMT_MAP: Readonly<Record<string, TextureFormatCode>> = {
  rgba8unorm: TEXTURE_FORMAT_RGBA8_UNORM,
  'rgba8unorm-srgb': TEXTURE_FORMAT_RGBA8_UNORM_SRGB,
  bgra8unorm: TEXTURE_FORMAT_BGRA8_UNORM,
  'bgra8unorm-srgb': TEXTURE_FORMAT_BGRA8_UNORM_SRGB,
  rgba16float: TEXTURE_FORMAT_RGBA16_FLOAT,
  rgba32float: TEXTURE_FORMAT_RGBA32_FLOAT,
  r8unorm: TEXTURE_FORMAT_R8_UNORM,
  rg8unorm: TEXTURE_FORMAT_RG8_UNORM,
  r16float: TEXTURE_FORMAT_R16_FLOAT,
  rg16float: TEXTURE_FORMAT_RG16_FLOAT,
  r32float: TEXTURE_FORMAT_R32_FLOAT,
  rg32float: TEXTURE_FORMAT_RG32_FLOAT,
  rg11b10ufloat: TEXTURE_FORMAT_RG11B10_UFLOAT,
  depth24plus: TEXTURE_FORMAT_DEPTH24_PLUS,
  'depth24plus-stencil8': TEXTURE_FORMAT_DEPTH24_PLUS_STENCIL8,
  depth32float: TEXTURE_FORMAT_DEPTH32_FLOAT,
};

export const kernelTextureFormatCode = (f: TextureFormatCode | string): TextureFormatCode =>
  typeof f === 'number' ? f : (FMT_MAP[f] ?? TEXTURE_FORMAT_RGBA8_UNORM);

function readKernelCapFlag(raw: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const member = raw[key];
  if (typeof member === 'function') return (member as () => boolean).call(raw) === true;
  return typeof member === 'boolean' ? member : fallback;
}

export function resolveKernelCapabilities(
  kernel: RenderKernelExecutionTarget,
  renderer: Pick<
    KernelStandardSceneRenderer,
    'supportsScene4Bgl' | 'supportsCompute' | 'supportsForwardExtras' | 'supportsExtendedLighting'
  >,
  hdrFormat: GPUTextureFormat,
) {
  const raw = kernel as unknown as Record<string, unknown>;
  const sb = renderer.supportsScene4Bgl;
  const comp = renderer.supportsCompute;
  const hdr = readKernelCapFlag(raw, 'supportsHdrColorTargets', hdrFormat === 'rgba16float' || sb);
  const d32s8 = readKernelCapFlag(raw, 'supportsDepth32FloatStencil8', false);
  const rg11 = readKernelCapFlag(raw, 'supportsRg11b10ufloatRenderable', false);
  const accel = readKernelCapFlag(raw, 'supportsSceneAccel', false);
  const backendKind: 'webgpu' | 'wgpu-native' | 'wgpu-webgl2' =
    raw.backendKind === 'rust-wgpu-native' || raw.backendKind === 'native-cabi'
      ? 'wgpu-native'
      : sb
        ? 'webgpu'
        : 'wgpu-webgl2';
  const deviceLimits =
    typeof raw.deviceLimits === 'function'
      ? (raw.deviceLimits as () => Readonly<Record<string, number>> | undefined)()
      : undefined;
  const rayQuery: RhiRayQueryCaps =
    backendKind !== 'wgpu-native'
      ? { supported: false, reason: 'backend-has-no-ray-query' }
      : !accel
        ? { supported: false, reason: 'adapter-lacks-feature' }
        : {
            supported: true,
            maxBlasGeometryCount: deviceLimits?.maxBlasGeometryCount ?? 0,
            maxBlasPrimitiveCount: deviceLimits?.maxBlasPrimitiveCount ?? 0,
            maxTlasInstanceCount: deviceLimits?.maxTlasInstanceCount ?? 0,
            maxAccelerationStructuresPerShaderStage:
              deviceLimits?.maxAccelerationStructuresPerShaderStage ?? 0,
          };
  const period = kernel.timestampPeriodNanoseconds?.();
  const hasTiming = period !== undefined && Number.isFinite(period) && period > 0;
  const rhiCaps: RhiCaps = {
    backendKind,
    compute: comp,
    storageBuffer: sb,
    storageTexture: comp,
    depthTextureLoad: sb,
    indirectDrawing: sb,
    firstInstanceIndirect: readKernelCapFlag(raw, 'supportsIndirectFirstInstance', false),
    multiDrawIndirect: false,
    pushConstants: false,
    textureBindingArray: false,
    samplerAliasing: true,
    timestampQuery: hasTiming,
    timestampPeriodNanoseconds: hasTiming ? period : null,
    float32Filterable: kernel.float32Filterable === true,
    textureImport: false,
    externalTexture: false,
    rgba16floatRenderable: hdr,
    rgba32floatRenderable: hdr,
    rg16floatRenderable: hdr,
    rgba16floatStorageLoad: comp && readKernelCapFlag(raw, 'supportsRgba16FloatStorageLoad', false),
    rg16floatStorageLoad: comp && readKernelCapFlag(raw, 'supportsRg16FloatStorageLoad', false),
    r16floatStorageLoad: comp && readKernelCapFlag(raw, 'supportsR16FloatStorageLoad', false),
    rg11b10ufloatRenderable: rg11,
    maxColorAttachments: deviceLimits?.maxColorAttachments ?? (sb ? 8 : 4),
    textureCompressionBc: kernel.textureCompressionBc === true,
    textureCompressionEtc2: kernel.textureCompressionEtc2 === true,
    textureCompressionAstc: kernel.textureCompressionAstc === true,
    rayQuery,
  };
  return {
    supportsCompute: comp,
    supportsStorageBuffer: sb,
    supportsForwardExtras: renderer.supportsForwardExtras,
    supportsExtendedLighting: renderer.supportsExtendedLighting,
    supportsIndirectDrawing: sb,
    supportsHdrColorTargets: hdr,
    supportsRg11b10ufloatRenderable: rg11,
    supportsDepth32FloatStencil8: d32s8,
    supportsSceneAccel: accel,
    backendKind,
    deviceLimits,
    rhiCaps,
  };
}
