// UE 5.9.0 ELumenReflectionPass::SingleLayerWater & ELumenReflectionPass::FrontLayerTranslucency.
// Reuses Lumen's existing refl-trace-v2 -> sp-setup-indirect -> refl-trace-hwrt -> refl-resolve
// pipeline for secondary water and front-most reflective translucent surfaces, strictly gated at
// zero passes and zero memory when absent or when Lumen reflections are disabled.

import { STANDARD_GBUFFER_WGSL } from '../../kernel/shader-deps.js';
import {
  type BindingSetBuilder,
  type KernelAssetApi,
  type KernelGraphBufferHandle,
  type KernelGraphTextureHandle,
  type KernelRenderGraphBuilderLike,
  SORT_FRONT_TO_BACK,
} from '../kernel-interfaces.js';
import {
  type BindingSetId,
  type BufferId,
  type KernelError,
  ok,
  PASS_TAG_GBUFFER,
  type Result,
  type SamplerId,
  type ShaderProgramId,
  type TextureId,
} from '../kernel-primitives.js';
import { applyPassViewportScissor } from '../standard-graph-passes.js';
import type { TemporalHistorySlot } from '../temporal-history.js';
import type { KernelStandardPipelineFrame } from '../types.js';

const COLOR_DOMAIN_LINEAR_HDR = 1;
const DRAW_FLAG_INSTANCING = 1;
const PASS_ATTACHMENT_ID_LUMEN_FRONT_LAYER = 14;

/**
 * Lightweight 4-BGL `LAYOUT_FAMILY_DEPTH_POSITION_ONLY` prepass shader (zero material texture
 * bindings -> compatible with both standard transparent PBR and custom SLW water materials).
 * Outputs world-space normal + effective roughness in `@location(0)` (`rgba16float`) and exact
 * Reverse-Z NDC depth in `@location(1)` (`r32float`), depth-tested against opaque `mainDepth`.
 */
export const WGSL_LUMEN_FRONT_LAYER_PREPASS = /* wgsl */ `
struct FrontLayerViewUniform {
  view_proj: mat4x4<f32>,
};
struct FrontLayerMaterialUniform {
  albedo: vec4<f32>,
  pbr_params: vec4<f32>,
  emissive_occ: vec4<f32>,
  normal_extra: vec4<f32>,
  uv_xform0: vec4<f32>,
  uv_xform1: vec4<f32>,
  physical0: vec4<f32>,
};
struct FrontLayerSceneObjectGpu {
  model: mat4x4<f32>,
  params0: vec4<f32>,
  params1: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u_view: FrontLayerViewUniform;
@group(1) @binding(0) var<uniform> u_mat: FrontLayerMaterialUniform;
@group(2) @binding(0) var<storage, read> s_objects: array<FrontLayerSceneObjectGpu>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

struct VsOut {
  @invariant @builtin(position) pos: vec4<f32>,
  @location(0) world_n: vec3<f32>,
  @location(1) @interpolate(flat) eff_rough: f32,
};

struct FsOut {
  @location(0) normal_rough: vec4<f32>,
  @location(1) front_depth: vec4<f32>,
};

fn fl_transform_normal(model: mat4x4<f32>, n: vec3<f32>) -> vec3<f32> {
  let c0 = model[0].xyz;
  let c1 = model[1].xyz;
  let c2 = model[2].xyz;
  let det_sign = select(1.0, -1.0, dot(c0, cross(c1, c2)) < 0.0);
  let wn = (cross(c1, c2) * n.x + cross(c2, c0) * n.y + cross(c0, c1) * n.z) * det_sign;
  let l2 = dot(wn, wn);
  return select(vec3<f32>(0.0, 1.0, 0.0), wn * inverseSqrt(l2), l2 > 1e-12);
}

// Front-layer translucency reads standard PBR material roughness in vertex stage
// (matching LAYOUT_FAMILY_DEPTH_POSITION_ONLY where bgl_mat is VERTEX-visible).
@vertex
fn vs_front_layer(
  @location(0) pos: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @builtin(instance_index) inst: u32,
) -> VsOut {
  let obj = s_objects[s_instance_rows[inst]];
  let wp = obj.model * vec4<f32>(pos, 1.0);
  var out: VsOut;
  out.pos = u_view.view_proj * wp;
  out.world_n = fl_transform_normal(obj.model, normal);
  let base_rough = clamp(u_mat.pbr_params.x, 0.04, 1.0);
  let cc = saturate(u_mat.physical0.x);
  let cc_rough = clamp(u_mat.physical0.y, 0.04, 1.0);
  out.eff_rough = select(base_rough, cc_rough, cc > 0.001);
  return out;
}

// Single-Layer Water uses custom water material uniform layouts; trace crisp specular
// water reflections (roughness 0.04) and let fs-surface.wgsl apply water roughness EnvBRDF.
@vertex
fn vs_slw(
  @location(0) pos: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @builtin(instance_index) inst: u32,
) -> VsOut {
  let obj = s_objects[s_instance_rows[inst]];
  let wp = obj.model * vec4<f32>(pos, 1.0);
  var out: VsOut;
  out.pos = u_view.view_proj * wp;
  out.world_n = fl_transform_normal(obj.model, normal);
  out.eff_rough = 0.04;
  return out;
}

@fragment
fn fs_main(in: VsOut, @builtin(front_facing) is_front: bool) -> FsOut {
  let n_len = length(in.world_n);
  var wn = select(vec3<f32>(0.0, 1.0, 0.0), in.world_n / n_len, n_len > 1e-5);
  if (!is_front) {
    wn = -wn;
  }
  return FsOut(vec4<f32>(wn, in.eff_rough), vec4<f32>(in.pos.z, 0.0, 0.0, 1.0));
}
`;

export const WGSL_LUMEN_CLEAR_REFL_CTRL = /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> refl_ctrl: array<u32>;
@compute @workgroup_size(1, 1, 1)
fn cs_main() {
  refl_ctrl[0] = 0u;
  refl_ctrl[1] = 0u;
  refl_ctrl[2] = 0u;
  refl_ctrl[3] = 0u;
}
`;

const LUMEN_WATER_GBUFFER_DECODE_WGSL = STANDARD_GBUFFER_WGSL.replace(
  /^\s*#define_import_path\s+[^\n]*\n?/gm,
  '',
).replace(
  /@id\(64003\)\s+override\s+standardSceneNormalLayout\s*:\s*u32\s*=\s*0u;/,
  'const standardSceneNormalLayout : u32 = 1u;',
);

/**
 * Unpacks Deferred SLW Water GBuffer (`normalPacked` + `specular`) into Lumen's secondary-surface
 * `normalRough` (`rgba16float`: world normal + roughness on SLW reflection pixels, `(0,0,0,1)` elsewhere).
 * Reuses `water-slw-inner-color` rasterization directly, eliminating the redundant `vs_slw` prepass
 * and supporting CPU Quadtree `WaterMesh` + Gerstner WPO natively.
 */
export const WGSL_LUMEN_UNPACK_WATER_GBUFFER = /* wgsl */ `
${LUMEN_WATER_GBUFFER_DECODE_WGSL}

@group(0) @binding(0) var gbufferA : texture_2d<u32>;
@group(0) @binding(1) var gbufferB : texture_2d<u32>;
@group(0) @binding(2) var out_normal_rough : texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn cs_unpack_compact(@builtin(global_invocation_id) gid : vec3<u32>) {
  let dims = textureDimensions(out_normal_rough);
  if (gid.x >= dims.x || gid.y >= dims.y) { return; }
  let px = vec2<i32>(gid.xy);
  let gbA = textureLoad(gbufferA, px, 0).r;
  let gbB = textureLoad(gbufferB, px, 0).r;
  let flags = (gbA >> 30u) & 3u;
  if (!compactGBufferSingleLayerWater(gbB) || (flags & COMPACT_WATER_FLAG_REFLECTIONS) == 0u) {
    textureStore(out_normal_rough, px, vec4<f32>(0.0, 0.0, 0.0, 1.0));
    return;
  }
  let n = decodeStandardGBufferNormal(vec2<u32>(gbA, 0u)).xyz;
  let unpackedB = unpack4x8unorm(gbB);
  textureStore(out_normal_rough, px, vec4<f32>(n, clamp(unpackedB.z, 0.04, 1.0)));
}

@compute @workgroup_size(8, 8, 1)
fn cs_unpack_full(@builtin(global_invocation_id) gid : vec3<u32>) {
  let dims = textureDimensions(out_normal_rough);
  if (gid.x >= dims.x || gid.y >= dims.y) { return; }
  let px = vec2<i32>(gid.xy);
  let gbA = textureLoad(gbufferA, px, 0).rg;
  let gbB = textureLoad(gbufferB, px, 0).r;
  let coverage = unpack4x8unorm(gbB).w;
  if (!fullGBufferSingleLayerWater(gbA) || (gbA.y & STANDARD_GBUFFER_WATER_REFLECTIONS_BIT) == 0u || coverage <= 0.0) {
    textureStore(out_normal_rough, px, vec4<f32>(0.0, 0.0, 0.0, 1.0));
    return;
  }
  let nr = decodeStandardGBufferNormal(gbA);
  textureStore(out_normal_rough, px, vec4<f32>(nr.xyz, clamp(nr.w, 0.04, 1.0)));
}
`;

export interface LumenSlwDeferredGbufferSource {
  readonly normalPacked: KernelGraphTextureHandle;
  readonly specular: KernelGraphTextureHandle;
  readonly isCompact: boolean;
}

export interface LumenSecondaryReflResult {
  readonly reflTex: KernelGraphTextureHandle;
  readonly frontDepthTex: KernelGraphTextureHandle;
  readonly isActive?: (() => boolean) | undefined;
}

export type LumenSecondaryReflInstaller = (
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  kind: 'slw' | 'front-layer',
  mainDepth: KernelGraphTextureHandle,
  queueRange: readonly [number, number],
  renderScale?: number,
  waterGbuffer?: LumenSlwDeferredGbufferSource,
) => Result<LumenSecondaryReflResult, KernelError>;

export type LumenSecondarySizeDesc =
  | { readonly width: number; readonly height: number }
  | { readonly scale: number }
  | Record<string, never>;

export interface LumenSecondaryReflContext {
  readonly name: string;
  readonly assets: KernelAssetApi;
  readonly isReflActive: () => boolean;
  readonly fullSizeDesc?: LumenSecondarySizeDesc | undefined;
  readonly halfSizeDesc?: LumenSecondarySizeDesc | undefined;
  readonly getUbo: () => { readonly offset: number; readonly length: number };
  readonly getHalfGroups: (frame: KernelStandardPipelineFrame) => readonly [number, number];
  readonly getFullGroups: (frame: KernelStandardPipelineFrame) => readonly [number, number];
  readonly shaders: {
    readonly reflTrace: ShaderProgramId;
    readonly spSetupIndirect: ShaderProgramId;
    readonly reflTraceHwrt: ShaderProgramId;
    readonly reflResolve: ShaderProgramId;
    readonly reflDenoise: ShaderProgramId;
    readonly reflSpatial: ShaderProgramId;
    readonly clearReflCtrl: ShaderProgramId;
    readonly linearSampler: SamplerId;
    readonly repeatSampler: SamplerId;
  };
  readonly handles: {
    readonly hzb: KernelGraphTextureHandle;
    readonly srcColor: KernelGraphTextureHandle;
    readonly gbufDiffuse: KernelGraphTextureHandle;
    readonly giRead: KernelGraphTextureHandle;
    readonly giGeomRead: KernelGraphTextureHandle;
    readonly sceneVelocity: KernelGraphTextureHandle;
    readonly dummyReflRead: KernelGraphTextureHandle;
    readonly rcFinalIrr: KernelGraphTextureHandle;
    readonly rcOcc: KernelGraphTextureHandle;
    readonly rcUbo: KernelGraphBufferHandle;
    readonly rcIndir: KernelGraphBufferHandle;
    readonly rcMeta: KernelGraphBufferHandle;
    readonly scUpdateCtx: KernelGraphBufferHandle;
    readonly wlgBuf: KernelGraphBufferHandle;
    readonly reflCtrl: KernelGraphBufferHandle;
    readonly reflHwrtRays: KernelGraphBufferHandle;
    readonly reflIndirectArgs: KernelGraphBufferHandle;
    readonly atmoIblCube?: KernelGraphTextureHandle | undefined;
    readonly lightFunctionAtlas?: KernelGraphTextureHandle | undefined;
  };
  readonly acquireHistory: (
    key: string,
    frame: KernelStandardPipelineFrame,
  ) => TemporalHistorySlot | undefined;
  readonly getDummyReflTextures: () => {
    readonly read: TextureId;
    readonly write: TextureId;
  };
  readonly getBuffers: () => {
    readonly rcUbo: BufferId;
    readonly rcIndir: BufferId;
    readonly rcMeta: BufferId;
    readonly wlg: BufferId;
    readonly reflCtrl: BufferId;
    readonly reflHwrtRays: BufferId;
    readonly reflIndirectArgs: BufferId;
    readonly dummyCustomCtrl: BufferId;
    readonly dummyCustomHits: BufferId;
  };
  readonly bindLightMods: (
    frame: KernelStandardPipelineFrame,
    b: BindingSetBuilder,
    startSlot: number,
  ) => void;
  readonly getPrepassShader: (
    kind: 'slw' | 'front-layer',
    depthFormat: GPUTextureFormat,
    skinned?: boolean,
  ) => ShaderProgramId | 0;
  readonly getWaterGbufferUnpackShader?: ((isCompact: boolean) => ShaderProgramId | 0) | undefined;
}

interface SecondaryHistPair {
  readonly read: KernelGraphTextureHandle;
  readonly write: KernelGraphTextureHandle;
}

interface SecondaryReflTextures {
  readonly prepassDepth: KernelGraphTextureHandle | undefined;
  readonly prepassDepthView: ReturnType<
    KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>['view']
  >;
  readonly normalRough: SecondaryHistPair;
  readonly frontDepthTex: KernelGraphTextureHandle;
  readonly reflRaw: KernelGraphTextureHandle;
  readonly reflRay: KernelGraphTextureHandle;
  readonly reflOut: KernelGraphTextureHandle;
  readonly reflHist: SecondaryHistPair;
  readonly reflMeta: SecondaryHistPair;
  readonly reflFilt: KernelGraphTextureHandle;
}

function importSecondaryHistPair(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: LumenSecondaryReflContext,
  key: string,
  colorDomain?: number,
): Result<SecondaryHistPair, KernelError> {
  const desc =
    colorDomain !== undefined
      ? { format: 'rgba16float' as const, colorDomain }
      : { format: 'rgba16float' as const };
  const rd = builder.importTexture(`${key}-read`, desc, (f) => {
    const slot = ctx.acquireHistory(key, f);
    return (slot?.read ?? ctx.getDummyReflTextures().read) as never;
  });
  if (!rd.ok) return rd;
  const wr = builder.importTexture(`${key}-write`, desc, (f) => {
    const slot = ctx.acquireHistory(key, f);
    return (slot?.write ?? ctx.getDummyReflTextures().write) as never;
  });
  if (!wr.ok) return wr;
  return ok({ read: rd.value, write: wr.value });
}

function createSecondaryReflTextures(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: LumenSecondaryReflContext,
  prefix: string,
  mainDepth: KernelGraphTextureHandle,
  depthFormat: GPUTextureFormat,
  scale: number,
  reuseMainDepth: boolean,
): Result<SecondaryReflTextures, KernelError> {
  const fullOpt: LumenSecondarySizeDesc = ctx.fullSizeDesc ?? (scale !== 1 ? { scale } : {});
  const halfOpt: LumenSecondarySizeDesc = ctx.halfSizeDesc ?? { scale: scale * 0.5 };
  let prepassDepth: KernelGraphTextureHandle | undefined;
  let frontDepthTex: KernelGraphTextureHandle = mainDepth;
  if (!reuseMainDepth) {
    const prepassRes = builder.createTexture(`${prefix}.depth`, {
      format: depthFormat,
      ...fullOpt,
    });
    if (!prepassRes.ok) return prepassRes;
    prepassDepth = prepassRes.value;
    const frontRes = builder.createTexture(`${prefix}.front-depth`, {
      format: 'r32float',
      ...fullOpt,
    });
    if (!frontRes.ok) return frontRes;
    frontDepthTex = frontRes.value;
  }
  const normalRough = importSecondaryHistPair(builder, ctx, `${prefix}.normal-rough-history`);
  if (!normalRough.ok) return normalRough;
  const reflRaw = builder.createTexture(`${prefix}.refl-raw`, {
    format: 'rgba16float',
    ...halfOpt,
    colorDomain: COLOR_DOMAIN_LINEAR_HDR,
  });
  if (!reflRaw.ok) return reflRaw;
  const reflRay = builder.createTexture(`${prefix}.refl-ray`, {
    format: 'rgba16float',
    ...halfOpt,
  });
  if (!reflRay.ok) return reflRay;
  const reflOut = builder.createTexture(`${prefix}.refl-resolved`, {
    format: 'rgba16float',
    ...fullOpt,
    colorDomain: COLOR_DOMAIN_LINEAR_HDR,
  });
  if (!reflOut.ok) return reflOut;
  const reflHist = importSecondaryHistPair(
    builder,
    ctx,
    `${prefix}.refl-history`,
    COLOR_DOMAIN_LINEAR_HDR,
  );
  if (!reflHist.ok) return reflHist;
  const reflMeta = importSecondaryHistPair(builder, ctx, `${prefix}.refl-meta-history`);
  if (!reflMeta.ok) return reflMeta;
  const reflFilt = builder.createTexture(`${prefix}.refl-filt`, {
    format: 'rgba16float',
    ...fullOpt,
    colorDomain: COLOR_DOMAIN_LINEAR_HDR,
  });
  if (!reflFilt.ok) return reflFilt;
  return ok({
    prepassDepth,
    prepassDepthView: builder.view(prepassDepth ?? mainDepth, { aspect: 'depth-only' }),
    normalRough: normalRough.value,
    frontDepthTex,
    reflRaw: reflRaw.value,
    reflRay: reflRay.value,
    reflOut: reflOut.value,
    reflHist: reflHist.value,
    reflMeta: reflMeta.value,
    reflFilt: reflFilt.value,
  });
}

function addSecondaryDenoisePasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: LumenSecondaryReflContext,
  prefix: string,
  tex: SecondaryReflTextures,
  isActive: () => boolean,
): Result<void, KernelError> {
  const h = ctx.handles;
  const s = ctx.shaders;
  // 7. UE 5.9.0 LumenReflectionDenoiserTemporal: surface + virtual hit-depth reprojection with
  // 21-tap YCoCg variance clamping (reuses refl-denoise in secondary-surface !has_mr mode).
  let denoiseBg: BindingSetId | 0 = 0;
  const pDenoise = builder.addComputePass(`${prefix}.refl-denoise`, {
    when: isActive,
    textureReads: [
      tex.reflOut,
      tex.reflHist.read,
      tex.reflMeta.read,
      tex.prepassDepthView,
      tex.normalRough.write,
      h.dummyReflRead,
      tex.normalRough.read,
      h.sceneVelocity,
    ],
    textureWrites: [tex.reflHist.write, tex.reflMeta.write],
    prepare(_frame, res) {
      const u = ctx.getUbo();
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, tex.reflOut);
      res.bindTexture(b, 2, tex.reflHist.read);
      res.bindTexture(b, 3, tex.reflMeta.read);
      res.bindTexture(b, 4, tex.prepassDepthView);
      res.bindTexture(b, 5, tex.normalRough.write);
      res.bindTexture(b, 6, h.dummyReflRead);
      res.bindTexture(b, 7, tex.normalRough.read);
      res.bindTexture(b, 8, tex.reflHist.write);
      res.bindTexture(b, 9, tex.reflMeta.write);
      res.bindTexture(b, 10, h.sceneVelocity);
      res.bindTexture(b, 11, h.dummyReflRead);
      denoiseBg = b.finish();
    },
    encode(pass, frame) {
      if (denoiseBg === 0) return;
      const [gx, gy] = ctx.getFullGroups(frame);
      if (gx > 0 && gy > 0) pass.dispatch(s.reflDenoise, denoiseBg, 0, 0, gx, gy, 1);
    },
  });
  if (!pDenoise.ok) return pDenoise;

  // 8. UE 5.9.0 LumenReflectionDenoiserSpatial: variance-guided Hammersley filter for 1-SPP Hit Lighting.
  let spatialBg: BindingSetId | 0 = 0;
  const pSpatial = builder.addComputePass(`${prefix}.refl-spatial`, {
    when: isActive,
    textureReads: [
      tex.reflHist.write,
      tex.reflMeta.write,
      tex.prepassDepthView,
      tex.normalRough.write,
      h.dummyReflRead,
    ],
    textureWrites: [tex.reflFilt],
    prepare(_frame, res) {
      const u = ctx.getUbo();
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, tex.reflHist.write);
      res.bindTexture(b, 2, tex.reflMeta.write);
      res.bindTexture(b, 3, tex.prepassDepthView);
      res.bindTexture(b, 4, tex.normalRough.write);
      res.bindTexture(b, 5, h.dummyReflRead);
      res.bindTexture(b, 6, tex.reflFilt);
      res.bindTexture(b, 7, h.dummyReflRead);
      spatialBg = b.finish();
    },
    encode(pass, frame) {
      if (spatialBg === 0) return;
      const [gx, gy] = ctx.getFullGroups(frame);
      if (gx > 0 && gy > 0) pass.dispatch(s.reflSpatial, spatialBg, 0, 0, gx, gy, 1);
    },
  });
  if (!pSpatial.ok) return pSpatial;
  return ok(undefined);
}

function addSecondarySurfacePreparationPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: LumenSecondaryReflContext,
  prefix: string,
  kind: 'slw' | 'front-layer',
  mainDepth: KernelGraphTextureHandle,
  depthFormat: GPUTextureFormat,
  queueRange: readonly [number, number],
  tex: SecondaryReflTextures,
  isActive: () => boolean,
  waterGbuffer?: LumenSlwDeferredGbufferSource,
): Result<void, KernelError> {
  const normalRough = tex.normalRough.write;
  if (waterGbuffer !== undefined) {
    let unpackBg: BindingSetId | 0 = 0;
    return builder.addComputePass(`${prefix}.unpack-water-gbuffer`, {
      when: (frame) => !frame.compositeOnly && isActive(),
      textureReads: [waterGbuffer.normalPacked, waterGbuffer.specular],
      textureWrites: [normalRough],
      prepare(_frame, res) {
        const b = res.beginBindingSet();
        res.bindTexture(b, 0, waterGbuffer.normalPacked);
        res.bindTexture(b, 1, waterGbuffer.specular);
        res.bindTexture(b, 2, normalRough);
        unpackBg = b.finish();
      },
      encode(pass, frame) {
        const shader = ctx.getWaterGbufferUnpackShader?.(waterGbuffer.isCompact) ?? 0;
        if (unpackBg === 0 || shader === 0) return;
        const [gx, gy] = ctx.getFullGroups(frame);
        if (gx > 0 && gy > 0) pass.dispatch(shader, unpackBg, 0, 0, gx, gy, 1);
      },
    });
  }
  const prepassDepth = tex.prepassDepth;
  if (prepassDepth === undefined) return ok(undefined);
  const hasStencil = depthFormat.includes('stencil');
  // 1. Copy opaque depth so hardware Z-test rejects occluded water/glass and keeps only front-most layer.
  const copyDepth = builder.addCopyTexturePass(`${prefix}.copy-depth`, {
    source: mainDepth,
    destination: prepassDepth,
    when: (frame) => !frame.compositeOnly && isActive(),
  });
  if (!copyDepth.ok) return copyDepth;
  // 2. Rasterize front-most secondary surface normal + roughness + exact Reverse-Z depth.
  return builder.addRasterPass(`${prefix}.prepass`, {
    when: (frame) => !frame.compositeOnly && isActive(),
    colorAttachments: [
      { target: normalRough, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
      { target: tex.frontDepthTex, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    depthAttachment: {
      target: prepassDepth,
      loadOp: 'load',
      storeOp: 'store',
      ...(hasStencil ? { stencilLoadOp: 'load' as const, stencilStoreOp: 'store' as const } : {}),
    },
    encode(pass, frame) {
      if (frame.skipScene4BglDraw) return;
      const overrideShader =
        kind === 'slw' &&
        frame.waterSlwLumenPrepassShaderId !== undefined &&
        frame.waterSlwLumenPrepassShaderId !== 0
          ? frame.waterSlwLumenPrepassShaderId
          : ctx.getPrepassShader(kind, depthFormat, false);
      if (overrideShader === 0) return;
      applyPassViewportScissor(pass, frame);
      const mask = frame.camera.cullMask ?? 0xffff_ffff;
      if (kind === 'front-layer' && frame.skinnedObjectCount > 0) {
        const skinnedShader = ctx.getPrepassShader(kind, depthFormat, true);
        const drawRange = (qMin: number, qMax: number, shader: ShaderProgramId) => {
          if (qMin > qMax) return;
          pass.drawRenderers({
            cullId: frame.mainCullId,
            passTag: PASS_TAG_GBUFFER,
            sortMode: SORT_FRONT_TO_BACK,
            drawFlags: DRAW_FLAG_INSTANCING,
            queueMin: qMin,
            queueMax: qMax,
            layerMask: mask,
            viewUniformOffset: frame.viewUniformOffset,
            viewUniformLength: frame.viewUniformLength,
            overrideShader: shader,
            passAttachmentId: PASS_ATTACHMENT_ID_LUMEN_FRONT_LAYER,
          });
        };
        const lo = queueRange[0];
        const hi = queueRange[1];
        drawRange(lo, Math.min(hi, 3198), overrideShader);
        if (skinnedShader !== 0 && lo <= 3199 && hi >= 3199) drawRange(3199, 3199, skinnedShader);
        drawRange(Math.max(lo, 3200), Math.min(hi, 3498), overrideShader);
        if (skinnedShader !== 0 && lo <= 3499 && hi >= 3499) drawRange(3499, 3499, skinnedShader);
        drawRange(Math.max(lo, 3500), hi, overrideShader);
        return;
      }
      pass.drawRenderers({
        cullId: frame.mainCullId,
        passTag: PASS_TAG_GBUFFER,
        sortMode: SORT_FRONT_TO_BACK,
        drawFlags: DRAW_FLAG_INSTANCING,
        queueMin: queueRange[0],
        queueMax: queueRange[1],
        layerMask: mask,
        viewUniformOffset: frame.viewUniformOffset,
        viewUniformLength: frame.viewUniformLength,
        overrideShader,
        passAttachmentId: PASS_ATTACHMENT_ID_LUMEN_FRONT_LAYER,
      });
    },
  });
}

/**
 * Installs a secondary-surface UE 5.9.0 Lumen reflection sub-pipeline (`SingleLayerWater` or
 * `FrontLayerTranslucency`) into the active `KernelRenderGraph`. Reuses the exact same
 * `refl-trace-v2` -> `sp-setup-indirect` -> `refl-trace-hwrt` -> `refl-resolve` shaders.
 */
export function addLumenSecondaryReflPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: LumenSecondaryReflContext,
  kind: 'slw' | 'front-layer',
  mainDepth: KernelGraphTextureHandle,
  queueRange: readonly [number, number],
  renderScale?: number,
  waterGbuffer?: LumenSlwDeferredGbufferSource,
): Result<LumenSecondaryReflResult, KernelError> {
  const prefix = `${ctx.name}.${kind}`;
  const scale = renderScale !== undefined && renderScale > 0 ? renderScale : 1;
  const depthFormat = mainDepth.format as GPUTextureFormat;
  const isActive = () => ctx.isReflActive();

  const texRes = createSecondaryReflTextures(
    builder,
    ctx,
    prefix,
    mainDepth,
    depthFormat,
    scale,
    waterGbuffer !== undefined,
  );
  if (!texRes.ok) return texRes;
  const tex = texRes.value;
  const { prepassDepthView, frontDepthTex, reflRaw, reflRay, reflOut } = tex;
  const normalRough = tex.normalRough.write;

  const prepRes = addSecondarySurfacePreparationPasses(
    builder,
    ctx,
    prefix,
    kind,
    mainDepth,
    depthFormat,
    queueRange,
    tex,
    isActive,
    waterGbuffer,
  );
  if (!prepRes.ok) return prepRes;

  const h = ctx.handles;
  const s = ctx.shaders;

  // 3a. GPU-timeline clear of shared reflCtrl counter (queue.writeBuffer runs before submit, not mid-encoder).
  let clearCtrlBg: BindingSetId | 0 = 0;
  const pClearCtrl = builder.addComputePass(`${prefix}.refl-clear-ctrl`, {
    when: isActive,
    bufferWrites: [h.reflCtrl],
    prepare(_frame, res) {
      const bufs = ctx.getBuffers();
      const b = res.beginBindingSet();
      b.bindBuffer(0, bufs.reflCtrl, 0);
      clearCtrlBg = b.finish();
    },
    encode(pass) {
      if (clearCtrlBg !== 0 && s.clearReflCtrl !== 0) {
        pass.dispatch(s.clearReflCtrl, clearCtrlBg, 0, 0, 1, 1, 1);
      }
    },
  });
  if (!pClearCtrl.ok) return pClearCtrl;

  // 3b. Half-res ray generation & compaction (reuses refl-trace-v2 in secondary-surface mode: dummy 1x1 t_metal_rough).
  let traceBg: BindingSetId | 0 = 0;
  const pTrace = builder.addComputePass(`${prefix}.refl-trace`, {
    when: isActive,
    textureReads: [
      prepassDepthView,
      h.hzb,
      normalRough,
      h.dummyReflRead,
      h.srcColor,
      h.gbufDiffuse,
      h.giRead,
      h.giGeomRead,
      h.rcFinalIrr,
      h.rcOcc,
    ],
    bufferReads: [h.rcUbo, h.rcIndir, h.rcMeta],
    textureWrites: [reflRaw, reflRay],
    bufferWrites: [h.reflCtrl, h.reflHwrtRays],
    prepare(_frame, res) {
      const bufs = ctx.getBuffers();
      const u = ctx.getUbo();
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, prepassDepthView);
      res.bindTexture(b, 2, h.hzb);
      res.bindTexture(b, 3, normalRough);
      res.bindTexture(b, 4, h.dummyReflRead);
      res.bindTexture(b, 5, h.srcColor);
      res.bindTexture(b, 6, h.gbufDiffuse);
      res.bindTexture(b, 7, h.giRead);
      res.bindTexture(b, 8, h.giGeomRead);
      b.bindBuffer(9, bufs.rcUbo, 0);
      b.bindBuffer(10, bufs.rcIndir, 0);
      b.bindBuffer(11, bufs.rcMeta, 0);
      res.bindTexture(b, 12, h.rcFinalIrr);
      res.bindTexture(b, 13, h.rcOcc);
      b.bindSampler(14, s.linearSampler);
      res.bindTexture(b, 15, reflRaw);
      res.bindTexture(b, 16, reflRay);
      b.bindBuffer(17, bufs.reflCtrl, 0);
      b.bindBuffer(18, bufs.reflHwrtRays, 0);
      res.bindTexture(b, 19, h.dummyReflRead);
      traceBg = b.finish();
    },
    encode(pass, frame) {
      if (traceBg === 0) return;
      const [gx, gy] = ctx.getHalfGroups(frame);
      if (gx > 0 && gy > 0) pass.dispatch(s.reflTrace, traceBg, 0, 0, gx, gy, 1);
    },
  });
  if (!pTrace.ok) return pTrace;

  // 4. Indirect dispatch setup for compacted water/glass rays (0 workgroups when 0 pixels covered).
  let indBg: BindingSetId | 0 = 0;
  const pInd = builder.addComputePass(`${prefix}.refl-setup-indirect`, {
    when: isActive,
    bufferReads: [h.reflCtrl],
    bufferWrites: [h.reflIndirectArgs],
    prepare(_frame, res) {
      const bufs = ctx.getBuffers();
      const u = ctx.getUbo();
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      b.bindBuffer(1, bufs.reflCtrl, 0);
      b.bindBuffer(2, bufs.reflIndirectArgs, 0);
      indBg = b.finish();
    },
    encode(pass) {
      if (indBg !== 0) pass.dispatch(s.spSetupIndirect, indBg, 0, 0, 1, 1, 1);
    },
  });
  if (!pInd.ok) return pInd;

  // 5. Wave-compacted HWRT trace against Scene TLAS + Surface Cache / Hit Lighting + Far Field + Sky.
  let hwrtBg: BindingSetId | 0 = 0;
  const hwrtTexR: KernelGraphTextureHandle[] = [
    h.rcFinalIrr,
    h.rcOcc,
    ...(h.atmoIblCube !== undefined ? [h.atmoIblCube] : []),
    ...(h.lightFunctionAtlas !== undefined ? [h.lightFunctionAtlas] : []),
  ];
  const pHwrt = builder.addComputePass(`${prefix}.refl-trace-hwrt`, {
    when: isActive,
    textureReads: hwrtTexR,
    bufferReads: [
      h.reflCtrl,
      h.reflHwrtRays,
      h.reflIndirectArgs,
      h.rcUbo,
      h.rcIndir,
      h.rcMeta,
      h.scUpdateCtx,
      h.wlgBuf,
    ],
    textureWrites: [reflRaw],
    prepare(frame, res) {
      const bufs = ctx.getBuffers();
      const u = ctx.getUbo();
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindSceneTlas(b, 1);
      res.bindSceneRtInstances(b, 2);
      res.bindSceneRtTriangles(b, 3);
      b.bindBuffer(4, bufs.reflCtrl, 0);
      b.bindBuffer(5, bufs.reflHwrtRays, 0);
      b.bindBuffer(6, bufs.rcUbo, 0);
      b.bindBuffer(7, bufs.rcIndir, 0);
      b.bindBuffer(8, bufs.rcMeta, 0);
      res.bindTexture(b, 9, h.rcFinalIrr);
      res.bindTexture(b, 10, h.rcOcc);
      b.bindSampler(11, s.linearSampler);
      res.bindTexture(b, 12, reflRaw);
      res.bindSceneRtTexTable(b, 13);
      res.bindSceneLights(b, 14);
      res.bindSceneLightTree(b, 15);
      b.bindTextureView(17, frame.envCubeTextureId ?? frame.defaultEnvCubeTexture, {
        dimension: 'cube',
        baseArrayLayer: 0,
      });
      b.bindSceneScMeshCards(18);
      b.bindSceneScCards(19);
      b.bindSceneScPageTable(20);
      b.bindSceneScDepthAtlas(21);
      b.bindSceneScFinalAtlas(22);
      b.bindSampler(23, s.repeatSampler);
      b.bindSceneScFeedbackRaw(24);
      b.bindBuffer(25, bufs.wlg, 0);
      b.bindSceneFarFieldTlas(26);
      b.bindSceneFarFieldRtInstances(27);
      b.bindBuffer(28, bufs.dummyCustomCtrl, 0);
      b.bindBuffer(29, bufs.dummyCustomHits, 0);
      ctx.bindLightMods(frame, b, 30);
      b.bindSceneScIndirectAtlas(36);
      hwrtBg = b.finish();
    },
    encode(pass) {
      const ind = ctx.getBuffers().reflIndirectArgs;
      if (hwrtBg !== 0 && ind !== 0) {
        pass.dispatchIndirect(s.reflTraceHwrt, hwrtBg, ind, 0);
      }
    },
  });
  if (!pHwrt.ok) return pHwrt;

  // 6. Full-res 2x2 tent + 5-tap GGX resolve (reuses refl-resolve in secondary-surface mode).
  let resBg: BindingSetId | 0 = 0;
  const pResolve = builder.addComputePass(`${prefix}.refl-resolve`, {
    when: isActive,
    textureReads: [reflRaw, reflRay, prepassDepthView, normalRough, h.dummyReflRead],
    textureWrites: [reflOut],
    prepare(_frame, res) {
      const u = ctx.getUbo();
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, reflRaw);
      res.bindTexture(b, 2, reflRay);
      res.bindTexture(b, 3, prepassDepthView);
      res.bindTexture(b, 4, normalRough);
      res.bindTexture(b, 5, h.dummyReflRead);
      res.bindTexture(b, 6, reflOut);
      res.bindTexture(b, 7, h.dummyReflRead);
      resBg = b.finish();
    },
    encode(pass, frame) {
      if (resBg === 0) return;
      const [gx, gy] = ctx.getFullGroups(frame);
      if (gx > 0 && gy > 0) pass.dispatch(s.reflResolve, resBg, 0, 0, gx, gy, 1);
    },
  });
  if (!pResolve.ok) return pResolve;

  const denoiseRes = addSecondaryDenoisePasses(builder, ctx, prefix, tex, isActive);
  if (!denoiseRes.ok) return denoiseRes;

  return ok({ reflTex: tex.reflFilt, frontDepthTex, isActive });
}

export function installOptionalLumenSecondaryRefl(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: {
    readonly extraMeta?: Readonly<Record<string, unknown>> | undefined;
    readonly setExtra?: ((key: string, handle: KernelGraphTextureHandle) => void) | undefined;
  },
  enabled: boolean,
  kind: 'slw' | 'front-layer',
  opaqueDepth: KernelGraphTextureHandle,
  queueRange: readonly [number, number],
  renderScale?: number,
  waterGbuffer?: LumenSlwDeferredGbufferSource,
): Result<LumenSecondaryReflResult | undefined, KernelError> {
  if (!enabled) return ok(undefined);
  const installer = targets.extraMeta?.lumenSecondaryReflInstaller as
    | LumenSecondaryReflInstaller
    | undefined;
  if (installer === undefined) return ok(undefined);
  const res = installer(builder, kind, opaqueDepth, queueRange, renderScale, waterGbuffer);
  if (!res.ok) return res;
  if (kind === 'slw') {
    targets.setExtra?.('lumenSlwRefl', res.value.reflTex);
  } else {
    targets.setExtra?.('lumenFrontLayerRefl', res.value.reflTex);
    targets.setExtra?.('lumenFrontLayerDepth', res.value.frontDepthTex);
  }
  return ok(res.value);
}
