// UE 5.9.0 LumenReflections.cpp:801-950,1372-1820 — 8x8 Tile Classification, Indirect Dispatch,
// Dynamic 1x1 Full-Res / 2x2 Half-Res Reflections, and PrevSceneColor SS Trace Pass Wiring.
//
// Keeps reflection tile buffer/shader lifecycle and RenderGraph pass registration modular so
// `lumen-hwrt-feature.ts` stays concise and easy to maintain.

import {
  WGSL_LUMEN_REFL_CLASSIFY_TILES,
  WGSL_LUMEN_REFL_DENOISE,
  WGSL_LUMEN_REFL_RESOLVE,
  WGSL_LUMEN_REFL_SPATIAL,
  WGSL_LUMEN_REFL_TRACE_HWRT,
  WGSL_LUMEN_REFL_TRACE_V2,
  WGSL_LUMEN_SP_SETUP_INDIRECT,
} from '../../kernel/lumen-wgsl.js';
import type {
  BindingSetBuilder,
  KernelAssetApi,
  KernelGraphBufferHandle,
  KernelGraphTextureHandle,
  KernelGraphTextureViewHandle,
  KernelRenderGraphBuilderLike,
} from '../kernel-interfaces.js';
import {
  type BindingSetId,
  type BufferId,
  type KernelError,
  ok,
  type Result,
  type SamplerId,
  type ShaderProgramId,
} from '../kernel-primitives.js';
import type { KernelStandardPipelineFrame } from '../types.js';
import {
  addCustomHitClearPass,
  addCustomHitResolvePasses,
  type CustomHitPassContext,
  type LumenCustomHitBuffers,
  type LumenCustomHitGraphHandles,
} from './lumen-custom-hit.js';

export type LumenReflectionDownsampleFactor = 1 | 2;

export const LUMEN_REFL_PBR_HIT_BOOKMARK_STRIDE_BYTES = 64;

const STORAGE_BUF_USAGE = 0x80 | 0x08 | 0x04; // STORAGE | COPY_DST | COPY_SRC
const INDIRECT_BUF_USAGE = 0x100 | STORAGE_BUF_USAGE;
const INDIRECT_ARGS_BYTES = 16;

export const WGSL_LUMEN_REFL_PBR_HIT_CLEAR = /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> s_pbr_hit_ctrl: array<atomic<u32>>;
@group(0) @binding(1) var<storage, read> s_pbr_hit_queue_raw: array<vec4<u32>>;

@compute @workgroup_size(1, 1, 1)
fn cs_main() {
  atomicStore(&s_pbr_hit_ctrl[0], 0u);
  atomicStore(&s_pbr_hit_ctrl[1], arrayLength(&s_pbr_hit_queue_raw) >> 2u);
  atomicStore(&s_pbr_hit_ctrl[2], 0u);
  atomicStore(&s_pbr_hit_ctrl[3], 0u);
}
`;

export const WGSL_LUMEN_REFL_PBR_HIT_SETUP_INDIRECT = /* wgsl */ `
@group(0) @binding(0) var<storage, read> s_pbr_hit_ctrl: array<u32>;
@group(0) @binding(1) var<storage, read_write> s_pbr_hit_indirect: array<u32>;

@compute @workgroup_size(1, 1, 1)
fn cs_main() {
  let raw_cnt = s_pbr_hit_ctrl[0];
  let cap = s_pbr_hit_ctrl[1];
  let hit_cnt = min(raw_cnt, cap);
  let wgs = (hit_cnt + 63u) >> 6u;
  s_pbr_hit_indirect[0] = wgs;
  s_pbr_hit_indirect[1] = select(0u, 1u, wgs > 0u);
  s_pbr_hit_indirect[2] = select(0u, 1u, wgs > 0u);
  s_pbr_hit_indirect[3] = hit_cnt;
}
`;

export interface LumenReflPbrHitShaders {
  readonly clearCtrl: ShaderProgramId;
  readonly traceStage1: ShaderProgramId;
  readonly setupIndirect: ShaderProgramId;
  readonly shadeStage2: ShaderProgramId;
}

export function registerLumenReflPbrHitShaders(
  assets: KernelAssetApi,
  name: string,
): Result<LumenReflPbrHitShaders, KernelError> {
  const created: ShaderProgramId[] = [];
  const cleanup = () => {
    for (const id of created) assets.destroyShaderProgram(id);
  };
  const specs = [
    ['clearCtrl', WGSL_LUMEN_REFL_PBR_HIT_CLEAR, 'cs_main', 'clear'],
    ['traceStage1', WGSL_LUMEN_REFL_TRACE_HWRT, 'cs_trace_stage1', 'stage1'],
    ['setupIndirect', WGSL_LUMEN_REFL_PBR_HIT_SETUP_INDIRECT, 'cs_main', 'setupIndirect'],
    ['shadeStage2', WGSL_LUMEN_REFL_TRACE_HWRT, 'cs_shade_pbr_hits', 'stage2'],
  ] as const;
  const out: Record<string, ShaderProgramId> = {};
  for (const [key, code, entry, tag] of specs) {
    const r = assets.registerShaderProgram({
      code,
      computeEntryPoint: entry,
      layoutFamilyId: 0,
      label: `${name}.reflPbrHit.${tag}`,
    });
    if (!r.ok) {
      cleanup();
      return r;
    }
    created.push(r.value);
    out[key] = r.value;
  }
  return ok(out as unknown as LumenReflPbrHitShaders);
}

export function destroyLumenReflPbrHitShaders(
  assets: KernelAssetApi,
  shaders: LumenReflPbrHitShaders,
): void {
  assets.destroyShaderProgram(shaders.clearCtrl);
  assets.destroyShaderProgram(shaders.traceStage1);
  assets.destroyShaderProgram(shaders.setupIndirect);
  assets.destroyShaderProgram(shaders.shadeStage2);
}

export interface LumenReflPbrHitBuffers {
  capacity: number;
  ctrl: BufferId;
  indirectArgs: BufferId;
  queue: BufferId;
}

export interface LumenReflPbrHitGraphHandles {
  readonly ctrl: KernelGraphBufferHandle;
  readonly indirectArgs: KernelGraphBufferHandle;
  readonly queue: KernelGraphBufferHandle;
}

export function createLumenReflPbrHitBuffers(): LumenReflPbrHitBuffers {
  const z = 0 as BufferId;
  return { capacity: 0, ctrl: z, indirectArgs: z, queue: z };
}

export function destroyLumenReflPbrHitBuffers(
  assets: KernelAssetApi,
  bufs: LumenReflPbrHitBuffers,
): void {
  const z = 0 as BufferId;
  if (bufs.ctrl !== 0) assets.destroyBuffer(bufs.ctrl);
  if (bufs.indirectArgs !== 0) assets.destroyBuffer(bufs.indirectArgs);
  if (bufs.queue !== 0) assets.destroyBuffer(bufs.queue);
  bufs.ctrl = z;
  bufs.indirectArgs = z;
  bufs.queue = z;
  bufs.capacity = 0;
}

export function ensureLumenReflPbrHitBuffers(
  assets: KernelAssetApi,
  name: string,
  bufs: LumenReflPbrHitBuffers,
  maxHits: number,
): boolean {
  const safeCap = Math.max(64, Math.floor(maxHits));
  if (bufs.capacity === safeCap && bufs.queue !== 0 && bufs.ctrl !== 0 && bufs.indirectArgs !== 0) {
    return true;
  }
  destroyLumenReflPbrHitBuffers(assets, bufs);
  const ctrlRes = assets.createBuffer({
    size: 16,
    usage: STORAGE_BUF_USAGE,
    label: `${name}.refl.pbrHitCtrl`,
  });
  if (!ctrlRes.ok) return false;
  const indRes = assets.createBuffer({
    size: INDIRECT_ARGS_BYTES,
    usage: INDIRECT_BUF_USAGE,
    label: `${name}.refl.pbrHitIndirect`,
  });
  if (!indRes.ok) {
    assets.destroyBuffer(ctrlRes.value);
    return false;
  }
  const qRes = assets.createBuffer({
    size: safeCap * LUMEN_REFL_PBR_HIT_BOOKMARK_STRIDE_BYTES,
    usage: STORAGE_BUF_USAGE,
    label: `${name}.refl.pbrHitQueue`,
  });
  if (!qRes.ok) {
    assets.destroyBuffer(ctrlRes.value);
    assets.destroyBuffer(indRes.value);
    return false;
  }
  bufs.ctrl = ctrlRes.value;
  bufs.indirectArgs = indRes.value;
  bufs.queue = qRes.value;
  bufs.capacity = safeCap;
  return true;
}

export function importLumenReflPbrHitHandles(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  name: string,
  ensureFrameResources: (frame: KernelStandardPipelineFrame) => void,
  bufs: LumenReflPbrHitBuffers,
  dummyBuf: BufferId,
): Result<LumenReflPbrHitGraphHandles, KernelError> {
  const ctrl = builder.importBuffer(`${name}.refl.pbrHitCtrl`, (f) => {
    ensureFrameResources(f);
    return (bufs.ctrl || dummyBuf) as BufferId;
  });
  if (!ctrl.ok) return ctrl;
  const indirectArgs = builder.importBuffer(`${name}.refl.pbrHitIndirect`, (f) => {
    ensureFrameResources(f);
    return (bufs.indirectArgs || dummyBuf) as BufferId;
  });
  if (!indirectArgs.ok) return indirectArgs;
  const queue = builder.importBuffer(`${name}.refl.pbrHitQueue`, (f) => {
    ensureFrameResources(f);
    return (bufs.queue || dummyBuf) as BufferId;
  });
  if (!queue.ok) return queue;
  return ok({ ctrl: ctrl.value, indirectArgs: indirectArgs.value, queue: queue.value });
}

export interface LumenReflPbrHitPassContext {
  readonly isHitLightingActive: (frame: KernelStandardPipelineFrame) => boolean;
  readonly shaders: LumenReflPbrHitShaders;
  readonly bufs: LumenReflPbrHitBuffers;
  readonly graphBufs: LumenReflPbrHitGraphHandles;
}

export interface LumenReflHwrtPassSpec {
  readonly prefix: string;
  readonly isActive: (frame: KernelStandardPipelineFrame) => boolean;
  readonly getUbo: (
    frame: KernelStandardPipelineFrame,
    res: {
      readonly writeUniform: (bytes: Uint8Array) => {
        readonly offset: number;
        readonly length: number;
      };
    },
  ) => { readonly offset: number; readonly length: number };
  readonly reflTraceHwrtShader: ShaderProgramId;
  readonly linearSampler: SamplerId;
  readonly repeatSampler: SamplerId;
  readonly reflRaw: KernelGraphTextureHandle;
  readonly rcFinalIrr: KernelGraphTextureHandle;
  readonly rcOcc: KernelGraphTextureHandle;
  readonly atmoIblCube?: KernelGraphTextureHandle | undefined;
  readonly lightFunctionAtlas?: KernelGraphTextureHandle | undefined;
  readonly reflCtrl: KernelGraphBufferHandle;
  readonly reflHwrtRays: KernelGraphBufferHandle;
  readonly reflIndirectArgs: KernelGraphBufferHandle;
  readonly rcUbo: KernelGraphBufferHandle;
  readonly rcIndir: KernelGraphBufferHandle;
  readonly rcMeta: KernelGraphBufferHandle;
  readonly scUpdateCtx: KernelGraphBufferHandle;
  readonly wlgBuf: KernelGraphBufferHandle;
  readonly customHitWriteBufs?: readonly KernelGraphBufferHandle[] | undefined;
  readonly getBuffers: (frame: KernelStandardPipelineFrame) => {
    readonly rcUbo: BufferId;
    readonly rcIndir: BufferId;
    readonly rcMeta: BufferId;
    readonly wlg: BufferId;
    readonly reflCtrl: BufferId;
    readonly reflHwrtRays: BufferId;
    readonly reflIndirectArgs: BufferId;
    readonly customCtrl: BufferId;
    readonly customHits: BufferId;
  };
  readonly bindLightMods: (
    frame: KernelStandardPipelineFrame,
    b: BindingSetBuilder,
    startSlot: number,
  ) => void;
  readonly pbrHit?: LumenReflPbrHitPassContext | undefined;
}

/**
 * Installs reflection HWRT trace plus optional UE 5.9.0 two-stage Standard PBR Hit Lighting
 * bookmark/compaction passes (`clear -> stage1 -> setup-indirect -> stage2`).
 * When `lightingMode === 'surface-cache'` (`isHitLightingActive === false`), Stage 2 passes
 * are skipped (`when: false`) and `refl-trace-hwrt` dispatches single-pass `cs_main` with zero
 * extra pass overhead.
 */
export function addLumenReflHwrtAndPbrHitPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  spec: LumenReflHwrtPassSpec,
): Result<void, KernelError> {
  const { prefix, isActive, pbrHit } = spec;
  const isPbrActive = (frame: KernelStandardPipelineFrame) =>
    pbrHit !== undefined && isActive(frame) && pbrHit.isHitLightingActive(frame);

  if (pbrHit !== undefined) {
    let pbrClearBg: BindingSetId | 0 = 0;
    const pClear = builder.addComputePass(`${prefix}.refl-pbr-hit-clear`, {
      when: isPbrActive,
      bufferReads: [pbrHit.graphBufs.queue],
      bufferWrites: [pbrHit.graphBufs.ctrl],
      prepare(_frame, res) {
        if (pbrHit.bufs.ctrl === 0 || pbrHit.bufs.queue === 0) {
          pbrClearBg = 0;
          return;
        }
        const b = res.beginBindingSet();
        b.bindBuffer(0, pbrHit.bufs.ctrl, 0);
        b.bindBuffer(1, pbrHit.bufs.queue, 0);
        pbrClearBg = b.finish();
      },
      encode(pass) {
        if (pbrClearBg !== 0) {
          pass.dispatch(pbrHit.shaders.clearCtrl, pbrClearBg, 0, 0, 1, 1, 1);
        }
      },
    });
    if (!pClear.ok) return pClear;
  }

  let hwrtBg: BindingSetId | 0 = 0;
  let hwrtShader: ShaderProgramId = spec.reflTraceHwrtShader;
  const hwrtTexR: KernelGraphTextureHandle[] = [
    spec.rcFinalIrr,
    spec.rcOcc,
    ...(spec.atmoIblCube !== undefined ? [spec.atmoIblCube] : []),
    ...(spec.lightFunctionAtlas !== undefined ? [spec.lightFunctionAtlas] : []),
  ];
  const hwrtBufW: KernelGraphBufferHandle[] = [
    ...(spec.customHitWriteBufs ?? []),
    ...(pbrHit !== undefined ? [pbrHit.graphBufs.ctrl, pbrHit.graphBufs.queue] : []),
  ];
  const pHwrt = builder.addComputePass(`${prefix}.refl-trace-hwrt`, {
    when: isActive,
    textureReads: hwrtTexR,
    bufferReads: [
      spec.reflCtrl,
      spec.reflHwrtRays,
      spec.reflIndirectArgs,
      spec.rcUbo,
      spec.rcIndir,
      spec.rcMeta,
      spec.scUpdateCtx,
      spec.wlgBuf,
    ],
    ...(hwrtBufW.length > 0 ? { bufferWrites: hwrtBufW } : {}),
    textureWrites: [spec.reflRaw],
    prepare(frame, res) {
      const bufs = spec.getBuffers(frame);
      const u = spec.getUbo(frame, res);
      const useStage1 =
        pbrHit?.isHitLightingActive(frame) === true &&
        pbrHit.bufs.ctrl !== 0 &&
        pbrHit.bufs.queue !== 0;
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindSceneTlas(b, 1);
      res.bindSceneRtInstances(b, 2);
      res.bindSceneRtTriangles(b, 3);
      b.bindBuffer(4, bufs.reflCtrl, 0);
      b.bindBuffer(5, bufs.reflHwrtRays, 0);
      if (useStage1) {
        // Stage 1 minimal binding set (`cs_trace_stage1`): zero light/WLG/RC/modifier bindings.
        b.bindSampler(11, spec.linearSampler);
        res.bindTexture(b, 12, spec.reflRaw);
        res.bindSceneRtTexTable(b, 13);
        b.bindTextureView(17, frame.envCubeTextureId ?? frame.defaultEnvCubeTexture, {
          dimension: 'cube',
          baseArrayLayer: 0,
        });
        b.bindSceneScMeshCards(18);
        b.bindSceneScCards(19);
        b.bindSceneScPageTable(20);
        b.bindSceneScDepthAtlas(21);
        b.bindSceneScFinalAtlas(22);
        b.bindSampler(23, spec.repeatSampler);
        b.bindSceneScFeedbackRaw(24);
        b.bindSceneFarFieldTlas(26);
        b.bindSceneFarFieldRtInstances(27);
        b.bindBuffer(28, bufs.customCtrl, 0);
        b.bindBuffer(29, bufs.customHits, 0);
        b.bindBuffer(37, pbrHit.bufs.ctrl, 0);
        b.bindBuffer(38, pbrHit.bufs.queue, 0);
        hwrtShader = pbrHit.shaders.traceStage1;
      } else {
        b.bindBuffer(6, bufs.rcUbo, 0);
        b.bindBuffer(7, bufs.rcIndir, 0);
        b.bindBuffer(8, bufs.rcMeta, 0);
        res.bindTexture(b, 9, spec.rcFinalIrr);
        res.bindTexture(b, 10, spec.rcOcc);
        b.bindSampler(11, spec.linearSampler);
        res.bindTexture(b, 12, spec.reflRaw);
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
        b.bindSampler(23, spec.repeatSampler);
        b.bindSceneScFeedbackRaw(24);
        b.bindBuffer(25, bufs.wlg, 0);
        b.bindSceneFarFieldTlas(26);
        b.bindSceneFarFieldRtInstances(27);
        b.bindBuffer(28, bufs.customCtrl, 0);
        b.bindBuffer(29, bufs.customHits, 0);
        spec.bindLightMods(frame, b, 30);
        b.bindSceneScIndirectAtlas(36);
        hwrtShader = spec.reflTraceHwrtShader;
      }
      hwrtBg = b.finish();
    },
    encode(pass, frame) {
      const ind = spec.getBuffers(frame).reflIndirectArgs;
      if (hwrtBg !== 0 && ind !== 0) {
        pass.dispatchIndirect(hwrtShader, hwrtBg, ind, 0);
      }
    },
  });
  if (!pHwrt.ok) return pHwrt;

  if (pbrHit !== undefined) {
    let pbrIndBg: BindingSetId | 0 = 0;
    const pInd = builder.addComputePass(`${prefix}.refl-pbr-hit-setup-indirect`, {
      when: isPbrActive,
      bufferReads: [pbrHit.graphBufs.ctrl],
      bufferWrites: [pbrHit.graphBufs.indirectArgs],
      prepare(_frame, res) {
        if (pbrHit.bufs.ctrl === 0 || pbrHit.bufs.indirectArgs === 0) {
          pbrIndBg = 0;
          return;
        }
        const b = res.beginBindingSet();
        b.bindBuffer(0, pbrHit.bufs.ctrl, 0);
        b.bindBuffer(1, pbrHit.bufs.indirectArgs, 0);
        pbrIndBg = b.finish();
      },
      encode(pass) {
        if (pbrIndBg !== 0) {
          pass.dispatch(pbrHit.shaders.setupIndirect, pbrIndBg, 0, 0, 1, 1, 1);
        }
      },
    });
    if (!pInd.ok) return pInd;

    let shadeBg: BindingSetId | 0 = 0;
    const pShade = builder.addComputePass(`${prefix}.refl-pbr-hit-shade`, {
      when: isPbrActive,
      textureReads: hwrtTexR,
      bufferReads: [
        pbrHit.graphBufs.queue,
        pbrHit.graphBufs.indirectArgs,
        spec.rcUbo,
        spec.rcIndir,
        spec.rcMeta,
        spec.scUpdateCtx,
        spec.wlgBuf,
      ],
      textureWrites: [spec.reflRaw],
      prepare(frame, res) {
        if (pbrHit.bufs.queue === 0 || pbrHit.bufs.indirectArgs === 0) {
          shadeBg = 0;
          return;
        }
        const bufs = spec.getBuffers(frame);
        const u = spec.getUbo(frame, res);
        const b = res.beginBindingSet();
        b.bindUniformSlice(0, u.offset, u.length);
        res.bindSceneTlas(b, 1);
        res.bindSceneRtInstances(b, 2);
        res.bindSceneRtTriangles(b, 3);
        b.bindBuffer(6, bufs.rcUbo, 0);
        b.bindBuffer(7, bufs.rcIndir, 0);
        b.bindBuffer(8, bufs.rcMeta, 0);
        res.bindTexture(b, 9, spec.rcFinalIrr);
        res.bindTexture(b, 10, spec.rcOcc);
        b.bindSampler(11, spec.linearSampler);
        res.bindTexture(b, 12, spec.reflRaw);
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
        b.bindSampler(23, spec.repeatSampler);
        b.bindBuffer(25, bufs.wlg, 0);
        b.bindSceneFarFieldTlas(26);
        b.bindSceneFarFieldRtInstances(27);
        spec.bindLightMods(frame, b, 30);
        b.bindSceneScIndirectAtlas(36);
        b.bindBuffer(38, pbrHit.bufs.queue, 0);
        b.bindBuffer(39, pbrHit.bufs.indirectArgs, 0);
        shadeBg = b.finish();
      },
      encode(pass) {
        if (shadeBg !== 0 && pbrHit.bufs.indirectArgs !== 0) {
          pass.dispatchIndirect(pbrHit.shaders.shadeStage2, shadeBg, pbrHit.bufs.indirectArgs, 0);
        }
      },
    });
    if (!pShade.ok) return pShade;
  }

  return ok(undefined);
}

export const WGSL_LUMEN_REFL_CLEAR_TRACE_TILES = /* wgsl */ `
@group(0) @binding(0) var<storage, read> s_clear_trace_tiles: array<u32>;
@group(0) @binding(1) var out_refl_raw: texture_storage_2d<rgba16float, write>;
@group(0) @binding(2) var out_refl_ray: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  if (wid.x >= arrayLength(&s_clear_trace_tiles)) {
    return;
  }
  let packed = s_clear_trace_tiles[wid.x];
  let tile_xy = vec2<i32>(i32(packed & 0xffffu), i32(packed >> 16u));
  let tp = tile_xy * 8 + vec2<i32>(lid.xy);
  let dims = vec2<i32>(textureDimensions(out_refl_raw));
  if (tp.x >= dims.x || tp.y >= dims.y) {
    return;
  }
  textureStore(out_refl_raw, tp, vec4<f32>(-1.0, -1.0, -1.0, 0.0));
  textureStore(out_refl_ray, tp, vec4<f32>(0.0, 0.0, 0.0, -1.0));
}
`;

export const WGSL_LUMEN_REFL_CLEAR_EMPTY_TILES = /* wgsl */ `
@group(0) @binding(0) var<storage, read> s_clear_tiles: array<u32>;
@group(0) @binding(1) var out_refl_resolved: texture_storage_2d<rgba16float, write>;
@group(0) @binding(2) var out_refl_hist: texture_storage_2d<rgba16float, write>;
@group(0) @binding(3) var out_refl_meta: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var out_refl_filt: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  if (wid.x >= arrayLength(&s_clear_tiles)) {
    return;
  }
  let packed = s_clear_tiles[wid.x];
  let tile_xy = vec2<i32>(i32(packed & 0xffffu), i32(packed >> 16u));
  let p = tile_xy * 8 + vec2<i32>(lid.xy);
  let dims = vec2<i32>(textureDimensions(out_refl_resolved));
  if (p.x >= dims.x || p.y >= dims.y) {
    return;
  }
  textureStore(out_refl_resolved, p, vec4<f32>(-1.0, -1.0, -1.0, 0.0));
  textureStore(out_refl_hist, p, vec4<f32>(-1.0, -1.0, -1.0, 0.0));
  textureStore(out_refl_meta, p, vec4<f32>(0.0));
  textureStore(out_refl_filt, p, vec4<f32>(0.0, 0.0, 0.0, -1.0));
}
`;

export function computeReflTraceExtent(
  rw: number,
  rh: number,
  downsampleFactor: LumenReflectionDownsampleFactor,
): {
  readonly traceW: number;
  readonly traceH: number;
  readonly maxReflRays: number;
} {
  const safeW = Math.max(1, Math.floor(rw));
  const safeH = Math.max(1, Math.floor(rh));
  const traceW = downsampleFactor === 1 ? safeW : Math.max(1, (safeW + 1) >>> 1);
  const traceH = downsampleFactor === 1 ? safeH : Math.max(1, (safeH + 1) >>> 1);
  return { traceW, traceH, maxReflRays: Math.max(1, traceW * traceH) };
}

export function computeReflTileCounts(
  rw: number,
  rh: number,
): {
  readonly resolveTilesX: number;
  readonly resolveTilesY: number;
  readonly traceTiles2x2X: number;
  readonly traceTiles2x2Y: number;
} {
  const safeW = Math.max(1, Math.floor(rw));
  const safeH = Math.max(1, Math.floor(rh));
  const resolveTilesX = Math.ceil(safeW / 8);
  const resolveTilesY = Math.ceil(safeH / 8);
  const traceTiles2x2X = Math.ceil(resolveTilesX / 2);
  const traceTiles2x2Y = Math.ceil(resolveTilesY / 2);
  return { resolveTilesX, resolveTilesY, traceTiles2x2X, traceTiles2x2Y };
}

export interface LumenReflTileShaders {
  readonly initIndirect: ShaderProgramId;
  readonly classifyTiles: ShaderProgramId;
  readonly classifyTraceTiles2x2: ShaderProgramId;
  readonly clearUnusedTraceTiles: ShaderProgramId;
  readonly clearEmptyTiles: ShaderProgramId;
  readonly reflTraceTiled: ShaderProgramId;
  readonly reflSetupIndirect: ShaderProgramId;
  readonly reflResolveTiled: ShaderProgramId;
  readonly reflDenoiseTiled: ShaderProgramId;
  readonly reflSpatialTiled: ShaderProgramId;
}

export function registerLumenReflTileShaders(
  assets: KernelAssetApi,
  name: string,
): Result<LumenReflTileShaders, KernelError> {
  const created: ShaderProgramId[] = [];
  const cleanup = () => {
    for (const id of created) assets.destroyShaderProgram(id);
  };
  const reg = (code: string, entry: string, tag: string) => {
    const r = assets.registerShaderProgram({
      code,
      computeEntryPoint: entry,
      layoutFamilyId: 0,
      label: `${name}.reflTile.${tag}`,
    });
    if (r.ok) created.push(r.value);
    else cleanup();
    return r;
  };

  const specs = [
    ['initIndirect', WGSL_LUMEN_REFL_CLASSIFY_TILES, 'cs_init_indirect', 'init'],
    ['classifyTiles', WGSL_LUMEN_REFL_CLASSIFY_TILES, 'cs_classify_tiles', 'classify'],
    [
      'classifyTraceTiles2x2',
      WGSL_LUMEN_REFL_CLASSIFY_TILES,
      'cs_classify_trace_tiles_2x2',
      'classify2x2',
    ],
    ['clearUnusedTraceTiles', WGSL_LUMEN_REFL_CLEAR_TRACE_TILES, 'cs_main', 'clearTrace'],
    ['clearEmptyTiles', WGSL_LUMEN_REFL_CLEAR_EMPTY_TILES, 'cs_main', 'clearEmpty'],
    ['reflTraceTiled', WGSL_LUMEN_REFL_TRACE_V2, 'cs_main_tiled', 'traceTiled'],
    ['reflSetupIndirect', WGSL_LUMEN_SP_SETUP_INDIRECT, 'cs_main_refl', 'setupIndirect'],
    ['reflResolveTiled', WGSL_LUMEN_REFL_RESOLVE, 'cs_main_tiled', 'resolveTiled'],
    ['reflDenoiseTiled', WGSL_LUMEN_REFL_DENOISE, 'cs_main_tiled', 'denoiseTiled'],
    ['reflSpatialTiled', WGSL_LUMEN_REFL_SPATIAL, 'cs_main_tiled', 'spatialTiled'],
  ] as const;

  const out: Record<string, ShaderProgramId> = {};
  for (const [key, code, entry, tag] of specs) {
    const r = reg(code, entry, tag);
    if (!r.ok) return r;
    out[key] = r.value;
  }
  return ok(out as unknown as LumenReflTileShaders);
}

export function destroyLumenReflTileShaders(
  assets: KernelAssetApi,
  shaders: LumenReflTileShaders,
): void {
  assets.destroyShaderProgram(shaders.initIndirect);
  assets.destroyShaderProgram(shaders.classifyTiles);
  assets.destroyShaderProgram(shaders.classifyTraceTiles2x2);
  assets.destroyShaderProgram(shaders.clearUnusedTraceTiles);
  assets.destroyShaderProgram(shaders.clearEmptyTiles);
  assets.destroyShaderProgram(shaders.reflTraceTiled);
  assets.destroyShaderProgram(shaders.reflSetupIndirect);
  assets.destroyShaderProgram(shaders.reflResolveTiled);
  assets.destroyShaderProgram(shaders.reflDenoiseTiled);
  assets.destroyShaderProgram(shaders.reflSpatialTiled);
}

export type LumenReflTileBufferKey =
  | 'activeTileArgs'
  | 'activeTiles'
  | 'clearTileArgs'
  | 'clearTiles'
  | 'tileMask'
  | 'traceTileArgs'
  | 'traceTiles'
  | 'clearTraceTileArgs'
  | 'clearTraceTiles';

const TILE_BUF_KEYS: readonly LumenReflTileBufferKey[] = [
  'activeTileArgs',
  'activeTiles',
  'clearTileArgs',
  'clearTiles',
  'tileMask',
  'traceTileArgs',
  'traceTiles',
  'clearTraceTileArgs',
  'clearTraceTiles',
];

export interface LumenReflTileBuffers {
  rw: number;
  rh: number;
  activeTileArgs: BufferId;
  activeTiles: BufferId;
  clearTileArgs: BufferId;
  clearTiles: BufferId;
  tileMask: BufferId;
  traceTileArgs: BufferId;
  traceTiles: BufferId;
  clearTraceTileArgs: BufferId;
  clearTraceTiles: BufferId;
}

export type LumenReflTileGraphHandles = Readonly<
  Record<LumenReflTileBufferKey, KernelGraphBufferHandle>
>;

export function createLumenReflTileBuffers(): LumenReflTileBuffers {
  const z = 0 as BufferId;
  return {
    rw: 0,
    rh: 0,
    activeTileArgs: z,
    activeTiles: z,
    clearTileArgs: z,
    clearTiles: z,
    tileMask: z,
    traceTileArgs: z,
    traceTiles: z,
    clearTraceTileArgs: z,
    clearTraceTiles: z,
  };
}

export function destroyLumenReflTileBuffers(
  assets: KernelAssetApi,
  bufs: LumenReflTileBuffers,
): void {
  const z = 0 as BufferId;
  for (const k of TILE_BUF_KEYS) {
    if (bufs[k] !== 0) assets.destroyBuffer(bufs[k]);
    bufs[k] = z;
  }
  bufs.rw = 0;
  bufs.rh = 0;
}

export function ensureLumenReflTileBuffers(
  assets: KernelAssetApi,
  name: string,
  bufs: LumenReflTileBuffers,
  rw: number,
  rh: number,
): boolean {
  const safeW = Math.max(1, Math.floor(rw));
  const safeH = Math.max(1, Math.floor(rh));
  if (bufs.rw === safeW && bufs.rh === safeH && bufs.activeTiles !== 0) {
    return true;
  }
  destroyLumenReflTileBuffers(assets, bufs);
  const { resolveTilesX, resolveTilesY, traceTiles2x2X, traceTiles2x2Y } = computeReflTileCounts(
    safeW,
    safeH,
  );
  const numResolveTiles = Math.max(1, resolveTilesX * resolveTilesY);
  const numTraceTiles = Math.max(1, traceTiles2x2X * traceTiles2x2Y);
  const specs: readonly (readonly [LumenReflTileBufferKey, number, number])[] = [
    ['activeTileArgs', INDIRECT_ARGS_BYTES, INDIRECT_BUF_USAGE],
    ['activeTiles', numResolveTiles * 4, STORAGE_BUF_USAGE],
    ['clearTileArgs', INDIRECT_ARGS_BYTES, INDIRECT_BUF_USAGE],
    ['clearTiles', numResolveTiles * 4, STORAGE_BUF_USAGE],
    ['tileMask', numResolveTiles * 4, STORAGE_BUF_USAGE],
    ['traceTileArgs', INDIRECT_ARGS_BYTES, INDIRECT_BUF_USAGE],
    ['traceTiles', numTraceTiles * 4, STORAGE_BUF_USAGE],
    ['clearTraceTileArgs', INDIRECT_ARGS_BYTES, INDIRECT_BUF_USAGE],
    ['clearTraceTiles', numTraceTiles * 4, STORAGE_BUF_USAGE],
  ];
  for (const [k, size, usage] of specs) {
    const r = assets.createBuffer({ size: Math.max(16, size), usage, label: `${name}.refl.${k}` });
    if (!r.ok) {
      destroyLumenReflTileBuffers(assets, bufs);
      return false;
    }
    bufs[k] = r.value;
  }
  bufs.rw = safeW;
  bufs.rh = safeH;
  return true;
}

export function importLumenReflTileHandles(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  name: string,
  ensureFrameResources: (frame: KernelStandardPipelineFrame) => void,
  bufs: LumenReflTileBuffers,
  dummyBuf: BufferId,
): Result<LumenReflTileGraphHandles, KernelError> {
  const out = {} as Record<LumenReflTileBufferKey, KernelGraphBufferHandle>;
  for (const k of TILE_BUF_KEYS) {
    const r = builder.importBuffer(`${name}.refl.${k}`, (f) => {
      ensureFrameResources(f);
      return (bufs[k] || dummyBuf) as BufferId;
    });
    if (!r.ok) return r;
    out[k] = r.value;
  }
  return ok(out);
}

export interface LumenTiledReflectionPassContext {
  readonly name: string;
  readonly isReflActive: (frame: KernelStandardPipelineFrame) => boolean;
  readonly getDownsampleFactor: () => LumenReflectionDownsampleFactor;
  readonly isCustomHitActive: (frame: KernelStandardPipelineFrame) => boolean;
  readonly getRenderDims: (frame: KernelStandardPipelineFrame) => {
    readonly rw: number;
    readonly rh: number;
  };
  readonly getUbo: () => { readonly offset: number; readonly length: number };
  readonly tileShaders: LumenReflTileShaders;
  readonly reflTraceHwrtShader: ShaderProgramId;
  readonly linearSampler: SamplerId;
  readonly repeatSampler: SamplerId;
  readonly tileBufs: LumenReflTileBuffers;
  readonly tileGraphBufs: LumenReflTileGraphHandles;
  readonly handles: {
    readonly depthView: KernelGraphTextureViewHandle;
    readonly hzb: KernelGraphTextureHandle;
    readonly gbufNormal: KernelGraphTextureHandle;
    readonly gbufMetalRough: KernelGraphTextureHandle;
    readonly gbufDiffuse: KernelGraphTextureHandle;
    readonly shadingAux: KernelGraphTextureHandle;
    readonly srcColor: KernelGraphTextureHandle;
    readonly prevSceneColor?: KernelGraphTextureHandle | undefined;
    readonly giRead: KernelGraphTextureHandle;
    readonly giGeomRead: KernelGraphTextureHandle;
    readonly sceneVelocity: KernelGraphTextureHandle;
    readonly dummyReflRead: KernelGraphTextureHandle;
    readonly rcFinalIrr: KernelGraphTextureHandle;
    readonly rcOcc: KernelGraphTextureHandle;
    readonly reflRaw: KernelGraphTextureHandle;
    readonly reflRay: KernelGraphTextureHandle;
    readonly reflResolved: KernelGraphTextureHandle;
    readonly reflHistRead: KernelGraphTextureHandle;
    readonly reflHistWrite: KernelGraphTextureHandle;
    readonly reflMetaRead: KernelGraphTextureHandle;
    readonly reflMetaWrite: KernelGraphTextureHandle;
    readonly reflFilt: KernelGraphTextureHandle;
    readonly rcUbo: KernelGraphBufferHandle;
    readonly rcIndir: KernelGraphBufferHandle;
    readonly rcMeta: KernelGraphBufferHandle;
    readonly scUpdateCtx: KernelGraphBufferHandle;
    readonly wlgBuf: KernelGraphBufferHandle;
    readonly reflCtrl: KernelGraphBufferHandle;
    readonly reflHwrtRays: KernelGraphBufferHandle;
    readonly reflIndirectArgs: KernelGraphBufferHandle;
    readonly customHit: LumenCustomHitGraphHandles;
    readonly atmoIblCube?: KernelGraphTextureHandle | undefined;
    readonly lightFunctionAtlas?: KernelGraphTextureHandle | undefined;
  };
  readonly getBuffers: () => {
    readonly rcUbo: BufferId;
    readonly rcIndir: BufferId;
    readonly rcMeta: BufferId;
    readonly wlg: BufferId;
    readonly reflCtrl: BufferId;
    readonly reflHwrtRays: BufferId;
    readonly reflIndirectArgs: BufferId;
    readonly customHitBufs: LumenCustomHitBuffers;
  };
  readonly customHitCtx?: CustomHitPassContext | undefined;
  /** Optional UE 5.9.0 two-stage Standard PBR Hit Lighting bookmark/compaction split. */
  readonly pbrHit?: LumenReflPbrHitPassContext | undefined;
  readonly bindLightMods: (
    frame: KernelStandardPipelineFrame,
    b: BindingSetBuilder,
    startSlot: number,
  ) => void;
}

function addTileClassificationPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: LumenTiledReflectionPassContext,
): Result<void, KernelError> {
  const { name, isReflActive, tileShaders: ts, tileBufs: tb, tileGraphBufs: tgh, handles: h } = ctx;

  let initBg: BindingSetId | 0 = 0;
  const pInit = builder.addComputePass(`${name}.refl-tile-init`, {
    when: isReflActive,
    bufferWrites: [
      tgh.activeTileArgs,
      tgh.clearTileArgs,
      tgh.traceTileArgs,
      tgh.clearTraceTileArgs,
      h.reflCtrl,
    ],
    prepare(_frame, res) {
      if (tb.activeTileArgs === 0) {
        initBg = 0;
        return;
      }
      const b = res.beginBindingSet();
      b.bindBuffer(5, tb.activeTileArgs, 0);
      b.bindBuffer(7, tb.clearTileArgs, 0);
      b.bindBuffer(10, tb.traceTileArgs, 0);
      b.bindBuffer(12, tb.clearTraceTileArgs, 0);
      b.bindBuffer(14, ctx.getBuffers().reflCtrl, 0);
      initBg = b.finish();
    },
    encode(pass) {
      if (initBg !== 0) pass.dispatch(ts.initIndirect, initBg, 0, 0, 1, 1, 1);
    },
  });
  if (!pInit.ok) return pInit;

  let clsBg: BindingSetId | 0 = 0;
  const pClassify = builder.addComputePass(`${name}.refl-classify-tiles`, {
    when: isReflActive,
    textureReads: [h.depthView, h.gbufNormal, h.gbufMetalRough, h.shadingAux],
    bufferWrites: [
      tgh.activeTileArgs,
      tgh.activeTiles,
      tgh.clearTileArgs,
      tgh.clearTiles,
      tgh.tileMask,
    ],
    prepare(_frame, res) {
      if (tb.activeTiles === 0) {
        clsBg = 0;
        return;
      }
      const u = ctx.getUbo();
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, h.depthView);
      res.bindTexture(b, 2, h.gbufNormal);
      res.bindTexture(b, 3, h.gbufMetalRough);
      res.bindTexture(b, 4, h.shadingAux);
      b.bindBuffer(5, tb.activeTileArgs, 0);
      b.bindBuffer(6, tb.activeTiles, 0);
      b.bindBuffer(7, tb.clearTileArgs, 0);
      b.bindBuffer(8, tb.clearTiles, 0);
      b.bindBuffer(9, tb.tileMask, 0);
      clsBg = b.finish();
    },
    encode(pass, frame) {
      if (clsBg === 0) return;
      const { rw, rh } = ctx.getRenderDims(frame);
      const { resolveTilesX, resolveTilesY } = computeReflTileCounts(rw, rh);
      pass.dispatch(ts.classifyTiles, clsBg, 0, 0, resolveTilesX, resolveTilesY, 1);
    },
  });
  if (!pClassify.ok) return pClassify;

  let cls2Bg: BindingSetId | 0 = 0;
  const pClassify2x2 = builder.addComputePass(`${name}.refl-classify-trace-tiles-2x2`, {
    when: (frame) => isReflActive(frame) && ctx.getDownsampleFactor() === 2,
    bufferReads: [tgh.tileMask],
    bufferWrites: [tgh.traceTileArgs, tgh.traceTiles, tgh.clearTraceTileArgs, tgh.clearTraceTiles],
    prepare(_frame, res) {
      if (tb.traceTiles === 0) {
        cls2Bg = 0;
        return;
      }
      const u = ctx.getUbo();
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      b.bindBuffer(9, tb.tileMask, 0);
      b.bindBuffer(10, tb.traceTileArgs, 0);
      b.bindBuffer(11, tb.traceTiles, 0);
      b.bindBuffer(12, tb.clearTraceTileArgs, 0);
      b.bindBuffer(13, tb.clearTraceTiles, 0);
      cls2Bg = b.finish();
    },
    encode(pass, frame) {
      if (cls2Bg === 0) return;
      const { rw, rh } = ctx.getRenderDims(frame);
      const { traceTiles2x2X, traceTiles2x2Y } = computeReflTileCounts(rw, rh);
      pass.dispatch(
        ts.classifyTraceTiles2x2,
        cls2Bg,
        0,
        0,
        Math.ceil(traceTiles2x2X / 8),
        Math.ceil(traceTiles2x2Y / 8),
        1,
      );
    },
  });
  return pClassify2x2.ok ? ok(undefined) : pClassify2x2;
}

function addTiledTraceAndHwrtPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: LumenTiledReflectionPassContext,
): Result<void, KernelError> {
  const { name, isReflActive, tileShaders: ts, tileBufs: tb, tileGraphBufs: tgh, handles: h } = ctx;
  const prevScHandle = h.prevSceneColor ?? h.dummyReflRead;

  let clearTrBg: BindingSetId | 0 = 0;
  const pClearTr = builder.addComputePass(`${name}.refl-clear-unused-trace-tiles`, {
    when: isReflActive,
    bufferReads: [tgh.clearTileArgs, tgh.clearTiles, tgh.clearTraceTileArgs, tgh.clearTraceTiles],
    textureWrites: [h.reflRaw, h.reflRay],
    prepare(_frame, res) {
      const ds = ctx.getDownsampleFactor();
      const tileBuf = ds === 1 ? tb.clearTiles : tb.clearTraceTiles;
      if (tileBuf === 0) {
        clearTrBg = 0;
        return;
      }
      const b = res.beginBindingSet();
      b.bindBuffer(0, tileBuf, 0);
      res.bindTexture(b, 1, h.reflRaw);
      res.bindTexture(b, 2, h.reflRay);
      clearTrBg = b.finish();
    },
    encode(pass) {
      if (clearTrBg === 0) return;
      const args = ctx.getDownsampleFactor() === 1 ? tb.clearTileArgs : tb.clearTraceTileArgs;
      if (args !== 0) pass.dispatchIndirect(ts.clearUnusedTraceTiles, clearTrBg, args, 0);
    },
  });
  if (!pClearTr.ok) return pClearTr;

  let traceBg: BindingSetId | 0 = 0;
  const pTrace = builder.addComputePass(`${name}.refl-trace`, {
    when: isReflActive,
    textureReads: [
      h.depthView,
      h.hzb,
      h.gbufNormal,
      h.gbufMetalRough,
      h.srcColor,
      h.gbufDiffuse,
      h.giRead,
      h.giGeomRead,
      h.rcFinalIrr,
      h.rcOcc,
      h.shadingAux,
      prevScHandle,
    ],
    bufferReads: [
      h.rcUbo,
      h.rcIndir,
      h.rcMeta,
      tgh.activeTileArgs,
      tgh.activeTiles,
      tgh.traceTileArgs,
      tgh.traceTiles,
    ],
    textureWrites: [h.reflRaw, h.reflRay],
    bufferWrites: [h.reflCtrl, h.reflHwrtRays],
    prepare(_frame, res) {
      const ds = ctx.getDownsampleFactor();
      const tileBuf = ds === 1 ? tb.activeTiles : tb.traceTiles;
      if (tileBuf === 0) {
        traceBg = 0;
        return;
      }
      const bufs = ctx.getBuffers();
      const u = ctx.getUbo();
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, h.depthView);
      res.bindTexture(b, 2, h.hzb);
      res.bindTexture(b, 3, h.gbufNormal);
      res.bindTexture(b, 4, h.gbufMetalRough);
      res.bindTexture(b, 5, h.srcColor);
      res.bindTexture(b, 6, h.gbufDiffuse);
      res.bindTexture(b, 7, h.giRead);
      res.bindTexture(b, 8, h.giGeomRead);
      b.bindBuffer(9, bufs.rcUbo, 0);
      b.bindBuffer(10, bufs.rcIndir, 0);
      b.bindBuffer(11, bufs.rcMeta, 0);
      res.bindTexture(b, 12, h.rcFinalIrr);
      res.bindTexture(b, 13, h.rcOcc);
      b.bindSampler(14, ctx.linearSampler);
      res.bindTexture(b, 15, h.reflRaw);
      res.bindTexture(b, 16, h.reflRay);
      b.bindBuffer(17, bufs.reflCtrl, 0);
      b.bindBuffer(18, bufs.reflHwrtRays, 0);
      res.bindTexture(b, 19, h.shadingAux);
      res.bindTexture(b, 21, prevScHandle);
      b.bindBuffer(22, tileBuf, 0);
      traceBg = b.finish();
    },
    encode(pass) {
      if (traceBg === 0) return;
      const args = ctx.getDownsampleFactor() === 1 ? tb.activeTileArgs : tb.traceTileArgs;
      if (args !== 0) pass.dispatchIndirect(ts.reflTraceTiled, traceBg, args, 0);
    },
  });
  if (!pTrace.ok) return pTrace;

  let indBg: BindingSetId | 0 = 0;
  const pInd = builder.addComputePass(`${name}.refl-setup-indirect`, {
    when: isReflActive,
    bufferWrites: [h.reflCtrl, h.reflIndirectArgs],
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
      if (indBg !== 0) pass.dispatch(ts.reflSetupIndirect, indBg, 0, 0, 1, 1, 1);
    },
  });
  if (!pInd.ok) return pInd;

  if (ctx.customHitCtx !== undefined) {
    const pClear = addCustomHitClearPass(builder, ctx.customHitCtx);
    if (!pClear.ok) return pClear;
  }

  const pHwrt = addLumenReflHwrtAndPbrHitPasses(builder, {
    prefix: name,
    isActive: isReflActive,
    getUbo: () => ctx.getUbo(),
    reflTraceHwrtShader: ctx.reflTraceHwrtShader,
    linearSampler: ctx.linearSampler,
    repeatSampler: ctx.repeatSampler,
    reflRaw: h.reflRaw,
    rcFinalIrr: h.rcFinalIrr,
    rcOcc: h.rcOcc,
    atmoIblCube: h.atmoIblCube,
    lightFunctionAtlas: h.lightFunctionAtlas,
    reflCtrl: h.reflCtrl,
    reflHwrtRays: h.reflHwrtRays,
    reflIndirectArgs: h.reflIndirectArgs,
    rcUbo: h.rcUbo,
    rcIndir: h.rcIndir,
    rcMeta: h.rcMeta,
    scUpdateCtx: h.scUpdateCtx,
    wlgBuf: h.wlgBuf,
    customHitWriteBufs: [h.customHit.ctrl, h.customHit.hits],
    getBuffers: (frame) => {
      const bufs = ctx.getBuffers();
      const ch = bufs.customHitBufs;
      const useCustom = ctx.isCustomHitActive(frame) && ch.ctrl !== 0 && ch.hits !== 0;
      return {
        rcUbo: bufs.rcUbo,
        rcIndir: bufs.rcIndir,
        rcMeta: bufs.rcMeta,
        wlg: bufs.wlg,
        reflCtrl: bufs.reflCtrl,
        reflHwrtRays: bufs.reflHwrtRays,
        reflIndirectArgs: bufs.reflIndirectArgs,
        customCtrl: useCustom ? ch.ctrl : ch.dummyCtrl,
        customHits: useCustom ? ch.hits : ch.dummyHits,
      };
    },
    bindLightMods: ctx.bindLightMods,
    pbrHit: ctx.pbrHit,
  });
  if (!pHwrt.ok) return pHwrt;

  if (ctx.customHitCtx !== undefined) {
    const pRes = addCustomHitResolvePasses(builder, ctx.customHitCtx);
    if (!pRes.ok) return pRes;
  }
  return ok(undefined);
}

function addTiledResolveAndDenoisePasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: LumenTiledReflectionPassContext,
): Result<void, KernelError> {
  const { name, isReflActive, tileShaders: ts, tileBufs: tb, tileGraphBufs: tgh, handles: h } = ctx;

  let clearBg: BindingSetId | 0 = 0;
  const pClearEmpty = builder.addComputePass(`${name}.refl-clear-empty-tiles`, {
    when: isReflActive,
    bufferReads: [tgh.clearTileArgs, tgh.clearTiles],
    textureWrites: [h.reflResolved, h.reflHistWrite, h.reflMetaWrite, h.reflFilt],
    prepare(_frame, res) {
      if (tb.clearTiles === 0) {
        clearBg = 0;
        return;
      }
      const b = res.beginBindingSet();
      b.bindBuffer(0, tb.clearTiles, 0);
      res.bindTexture(b, 1, h.reflResolved);
      res.bindTexture(b, 2, h.reflHistWrite);
      res.bindTexture(b, 3, h.reflMetaWrite);
      res.bindTexture(b, 4, h.reflFilt);
      clearBg = b.finish();
    },
    encode(pass) {
      if (clearBg !== 0 && tb.clearTileArgs !== 0) {
        pass.dispatchIndirect(ts.clearEmptyTiles, clearBg, tb.clearTileArgs, 0);
      }
    },
  });
  if (!pClearEmpty.ok) return pClearEmpty;

  let resolveBg: BindingSetId | 0 = 0;
  const pResolve = builder.addComputePass(`${name}.refl-resolve`, {
    when: isReflActive,
    textureReads: [h.reflRaw, h.reflRay, h.depthView, h.gbufNormal, h.gbufMetalRough, h.shadingAux],
    bufferReads: [tgh.activeTileArgs, tgh.activeTiles],
    textureWrites: [h.reflResolved],
    prepare(_frame, res) {
      if (tb.activeTiles === 0) {
        resolveBg = 0;
        return;
      }
      const u = ctx.getUbo();
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, h.reflRaw);
      res.bindTexture(b, 2, h.reflRay);
      res.bindTexture(b, 3, h.depthView);
      res.bindTexture(b, 4, h.gbufNormal);
      res.bindTexture(b, 5, h.gbufMetalRough);
      res.bindTexture(b, 6, h.reflResolved);
      res.bindTexture(b, 7, h.shadingAux);
      b.bindBuffer(8, tb.activeTiles, 0);
      resolveBg = b.finish();
    },
    encode(pass) {
      if (resolveBg !== 0 && tb.activeTileArgs !== 0) {
        pass.dispatchIndirect(ts.reflResolveTiled, resolveBg, tb.activeTileArgs, 0);
      }
    },
  });
  if (!pResolve.ok) return pResolve;

  let denoiseBg: BindingSetId | 0 = 0;
  const pDenoise = builder.addComputePass(`${name}.refl-denoise`, {
    when: isReflActive,
    textureReads: [
      h.reflResolved,
      h.reflHistRead,
      h.reflMetaRead,
      h.depthView,
      h.gbufNormal,
      h.gbufMetalRough,
      h.giGeomRead,
      h.sceneVelocity,
      h.shadingAux,
    ],
    bufferReads: [tgh.activeTileArgs, tgh.activeTiles],
    textureWrites: [h.reflHistWrite, h.reflMetaWrite],
    prepare(_frame, res) {
      if (tb.activeTiles === 0) {
        denoiseBg = 0;
        return;
      }
      const u = ctx.getUbo();
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, h.reflResolved);
      res.bindTexture(b, 2, h.reflHistRead);
      res.bindTexture(b, 3, h.reflMetaRead);
      res.bindTexture(b, 4, h.depthView);
      res.bindTexture(b, 5, h.gbufNormal);
      res.bindTexture(b, 6, h.gbufMetalRough);
      res.bindTexture(b, 7, h.giGeomRead);
      res.bindTexture(b, 8, h.reflHistWrite);
      res.bindTexture(b, 9, h.reflMetaWrite);
      res.bindTexture(b, 10, h.sceneVelocity);
      res.bindTexture(b, 11, h.shadingAux);
      b.bindBuffer(12, tb.activeTiles, 0);
      denoiseBg = b.finish();
    },
    encode(pass) {
      if (denoiseBg !== 0 && tb.activeTileArgs !== 0) {
        pass.dispatchIndirect(ts.reflDenoiseTiled, denoiseBg, tb.activeTileArgs, 0);
      }
    },
  });
  if (!pDenoise.ok) return pDenoise;

  let spatialBg: BindingSetId | 0 = 0;
  const pSpatial = builder.addComputePass(`${name}.refl-spatial`, {
    when: isReflActive,
    textureReads: [
      h.reflHistWrite,
      h.reflMetaWrite,
      h.depthView,
      h.gbufNormal,
      h.gbufMetalRough,
      h.shadingAux,
    ],
    bufferReads: [tgh.activeTileArgs, tgh.activeTiles],
    textureWrites: [h.reflFilt],
    prepare(_frame, res) {
      if (tb.activeTiles === 0) {
        spatialBg = 0;
        return;
      }
      const u = ctx.getUbo();
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, h.reflHistWrite);
      res.bindTexture(b, 2, h.reflMetaWrite);
      res.bindTexture(b, 3, h.depthView);
      res.bindTexture(b, 4, h.gbufNormal);
      res.bindTexture(b, 5, h.gbufMetalRough);
      res.bindTexture(b, 6, h.reflFilt);
      res.bindTexture(b, 7, h.shadingAux);
      b.bindBuffer(8, tb.activeTiles, 0);
      spatialBg = b.finish();
    },
    encode(pass) {
      if (spatialBg !== 0 && tb.activeTileArgs !== 0) {
        pass.dispatchIndirect(ts.reflSpatialTiled, spatialBg, tb.activeTileArgs, 0);
      }
    },
  });
  return pSpatial.ok ? ok(undefined) : pSpatial;
}

/**
 * Installs the UE 5.9.0 tile-classified, indirect-dispatched Lumen reflection pipeline
 * (`1x1` full-res or `2x2` half-res) into `builder`. Rough and sky 8x8 tiles run only the
 * lightweight clear pass and execute zero reflection trace/resolve/denoise/spatial work.
 */
export function addLumenTiledReflectionPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: LumenTiledReflectionPassContext,
): Result<void, KernelError> {
  const pCls = addTileClassificationPasses(builder, ctx);
  if (!pCls.ok) return pCls;
  const pTrace = addTiledTraceAndHwrtPasses(builder, ctx);
  if (!pTrace.ok) return pTrace;
  return addTiledResolveAndDenoisePasses(builder, ctx);
}
