// UE 5.8.1 15-Pass Temporal Super Resolution (TSR) KernelRenderFeature for
// `@forgeax/engine-render-kernel`. Consumes the single-authority WGSL stages
// directly from `@forgeax/engine-shader`:
//   1. tsr_measure_opaque     (pre-fog flickering luma guide)
//   2. tsr_dilate             (Reverse-Z closest-depth velocity dilation + moving mask)
//   3. tsr_analyze            (DecimateHistory: GCS input/history, moire reprojection, decimate)
//   4. tsr_resurrect_guide    (DecimateHistory persistent snapshot guide reprojection)
//   5. tsr_moire_clamp        (ComputeMoireError stage 1)
//   6. tsr_moire_measure      (ComputeMoireError stage 2)
//   7. tsr_moire_update       (ComputeMoireError stage 3)
//   8. tsr_moire_history      (ComputeMoireError stage 4 -> moireWrite + moireError)
//   9. tsr_clamp              (AnnihilateMutually3x3 for current history)
//  10. tsr_measure            (MeasureRejection for current history)
//  11. tsr_clamp              (AnnihilateMutually3x3 for resurrected snapshot)
//  12. tsr_resurrect_measure  (MeasureRejection for resurrected snapshot)
//  13. tsr_reject             (TSRRejectShading -> guideWrite + rejection decision)
//  14. tsr_spatial            (TSRSpatialAntiAliasing)
//  15. tsr_reconstruct        (Lean 16x8 TSRUpdateHistory -> color + stability [+ optional half HDR])
//  +   tsr-resurrection-store (persistent 2-slot ring snapshot every 31 frames)

import {
  TSR_ANALYZE_FRAGMENT_WGSL,
  TSR_ANALYZE_WGSL,
  TSR_CLAMP_FRAGMENT_WGSL,
  TSR_CLAMP_WGSL,
  TSR_DILATE_FRAGMENT_VELOCITY_WGSL,
  TSR_DILATE_VELOCITY_WGSL,
  TSR_MEASURE_FRAGMENT_WGSL,
  TSR_MEASURE_WGSL,
  TSR_MOIRE_CLAMP_FRAGMENT_WGSL,
  TSR_MOIRE_CLAMP_WGSL,
  TSR_MOIRE_HISTORY_FRAGMENT_WGSL,
  TSR_MOIRE_HISTORY_WGSL,
  TSR_MOIRE_MEASURE_FRAGMENT_WGSL,
  TSR_MOIRE_MEASURE_WGSL,
  TSR_MOIRE_UPDATE_FRAGMENT_WGSL,
  TSR_MOIRE_UPDATE_WGSL,
  TSR_OPAQUE_FRAGMENT_WGSL,
  TSR_OPAQUE_WGSL,
  TSR_RECONSTRUCT_FRAGMENT_WGSL,
  TSR_RECONSTRUCT_HALF_WGSL,
  TSR_RECONSTRUCT_LEAN_HALF_WGSL,
  TSR_RECONSTRUCT_LEAN_WGSL,
  TSR_RECONSTRUCT_WGSL,
  TSR_REJECT_FRAGMENT_WGSL,
  TSR_REJECT_WGSL,
  TSR_RESURRECT_CLAMP_FRAGMENT_WGSL,
  TSR_RESURRECT_CLAMP_WGSL,
  TSR_RESURRECT_GUIDE_FRAGMENT_WGSL,
  TSR_RESURRECT_GUIDE_WGSL,
  TSR_RESURRECT_MEASURE_FRAGMENT_WGSL,
  TSR_RESURRECT_MEASURE_WGSL,
  TSR_SPATIAL_FRAGMENT_WGSL,
  TSR_SPATIAL_WGSL,
} from '@forgeax/engine-shader';
import type { KernelBindGroupLayoutEntry, KernelOwnedAssetApi } from '../../contract.js';
import {
  TEXTURE_FORMAT_R32_UINT,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA16_FLOAT,
} from '../../dynamic-texture.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import { TemporalHistoryPool, type TemporalHistorySlot } from '../../graph/temporal-history.js';
import type {
  KernelGraphBufferHandle,
  KernelGraphTextureHandle,
  KernelGraphTextureRef,
  KernelRenderFeature,
  KernelRenderFeatureStage,
} from '../../graph/types.js';
import type {
  BindingSetId,
  BufferId,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from '../../handles.js';
import { kernelMat4Invert, resolveRenderScaledExtent } from '../math.js';
import type { KernelStandardCameraInput, KernelStandardPipelineFrame } from '../types.js';
import {
  SCENE_COVERAGE_EXTRA_KEY,
  SCENE_SECONDARY_REACTIVITY_EXTRA_KEY,
  SCENE_VELOCITY_EXTRA_KEY,
  SCENE_VELOCITY_VIEW_BYTES,
} from './scene-velocity-feature.js';
import type { TaaSceneVelocitySource } from './taa-feature.js';

export const TSR_OPAQUE_GUIDE_EXTRA_KEY = 'tsrOpaqueGuide';

const FIRST_PRIMES = [2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37, 41, 43, 47, 53, 59, 61] as const;

const TSR_PARAMS_BYTES = 320;
const TSR_RESURRECTION_INTERVAL = 31;
const TSR_RESURRECTION_MIN_AGE = 2;
const TAA_FLICKER_PERIOD = 2;
const TAA_FLICKER_FRAME_RATE_CAP = 60;
const TAA_FLICKER_MAX_PARALLAX_VELOCITY = 10;
const TAA_FLICKER_MIN_BLEND = 0.05;
const STORAGE_HISTORY_USAGE = 0x01 | 0x02 | 0x04 | 0x08 | 0x10;
const RASTER_HISTORY_USAGE = 0x01 | 0x02 | 0x04 | 0x10;
const RESURRECTION_SLOT_USAGE = 0x01 | 0x02 | 0x04;
const GPU_BUF_COPY_SRC = 0x04;
const GPU_BUF_COPY_DST = 0x08;
const GPU_BUF_UNIFORM = 0x40;
const GPU_BUF_STORAGE = 0x80;

// GPU-resident exposure sync for pre-fog `tsr-measure-opaque`: reads AutoExposure EyeAdaptationBuffer
// (`vec4<f32>(gain, validFlag, gen, fallback)`) with fallback guard when uninitialized or invalid.
const WGSL_TSR_TRANSLUCENT_RESPONSE_COMMON = /* wgsl */ `
struct TsrResponseParams {
  jitter: vec2<f32>,
  prevJitter: vec2<f32>,
  inputSize: vec2<f32>,
  prevInputSize: vec2<f32>,
  historyValid: u32,
  analysisValid: u32,
  frameIndex: u32,
  hasSecondary: u32,
  hasCoverage: u32,
  deltaSeconds: f32,
  outputSize: vec2<f32>,
  depthModel: vec4<f32>,
  flicker: vec4<f32>,
  clipToPrevClip: mat4x4<f32>,
  rotationalClipToPrevClip: mat4x4<f32>,
  projectionZ: vec4<f32>,
  clipToResurrectionClip: mat4x4<f32>,
  resurrection: vec4<u32>,
};
@group(0) @binding(0) var moireFieldTex: texture_2d<f32>;
@group(0) @binding(1) var dilatedTex: texture_2d<f32>;
@group(0) @binding(2) var prevResponseTex: texture_2d<f32>;
@group(0) @binding(3) var decisionInTex: texture_2d<f32>;
@group(0) @binding(4) var guideInTex: texture_2d<f32>;
@group(0) @binding(5) var inputGcsTex: texture_2d<f32>;
@group(0) @binding(6) var historyGcsTex: texture_2d<f32>;
@group(0) @binding(7) var resurrectedTex: texture_2d<f32>;
@group(0) @binding(8) var linearSampler: sampler;
@group(0) @binding(9) var<uniform> params: TsrResponseParams;

struct TsrTranslucentResponseOut {
  @location(0) guide: vec4<f32>,
  @location(1) decision: vec4<f32>,
  @location(2) response: vec4<f32>,
};

fn tsrLoadShare(p: vec2<i32>, maxIn: vec2<i32>) -> f32 {
  return clamp(textureLoad(moireFieldTex, clamp(p, vec2<i32>(0), maxIn), 0).z * 4.0, 0.0, 1.0);
}

fn tsrLoadPrevResponse(p: vec2<i32>, maxIn: vec2<i32>) -> vec4<f32> {
  let cp = clamp(p, vec2<i32>(0), maxIn);
  let uv = (vec2<f32>(cp) + vec2<f32>(0.5)) / max(params.inputSize, vec2<f32>(1.0));
  let motionUv = textureLoad(dilatedTex, cp, 0).xy;
  let prevUv = uv - motionUv;
  if (prevUv.x < 0.0 || prevUv.x > 1.0 || prevUv.y < 0.0 || prevUv.y > 1.0) {
    return vec4<f32>(0.0);
  }
  let prevSize = max(vec2<f32>(textureDimensions(prevResponseTex)), vec2<f32>(1.0));
  let low = vec2<f32>(0.5) / prevSize;
  let high = max((params.prevInputSize - vec2<f32>(0.5)) / prevSize, low);
  let sampleUv = clamp(prevUv * params.prevInputSize / prevSize, low, high);
  return textureSampleLevel(prevResponseTex, linearSampler, sampleUv, 0.0);
}

fn evalTsrTranslucentResponse(pixel: vec2<i32>) -> TsrTranslucentResponseOut {
  let maxIn = max(vec2<i32>(params.inputSize) - vec2<i32>(1), vec2<i32>(0));
  let cp = clamp(pixel, vec2<i32>(0), maxIn);
  let share = tsrLoadShare(cp, maxIn);
  var prev1 = share;
  var prev2 = share;
  var depart1 = 0.0;
  var depart2 = 0.0;
  var arrive = 0.0;
  var departNear = false;
  if (params.historyValid != 0u && params.analysisValid != 0u) {
    let prev = tsrLoadPrevResponse(cp, maxIn);
    prev1 = prev.r;
    prev2 = prev.g;
    depart1 = smoothstep(0.03, 0.15, prev1 - share);
    depart2 = smoothstep(0.03, 0.15, prev2 - max(prev1, share));
    arrive = smoothstep(0.03, 0.15, share - prev1);
    if (share < 0.05 && depart1 <= 0.25 && depart2 <= 0.25) {
      for (var dy = -2; dy <= 2; dy = dy + 1) {
        for (var dx = -2; dx <= 2; dx = dx + 1) {
          if (dx == 0 && dy == 0) { continue; }
          let np = clamp(pixel + vec2<i32>(dx, dy), vec2<i32>(0), maxIn);
          let ns = tsrLoadShare(np, maxIn);
          let nprev = tsrLoadPrevResponse(np, maxIn);
          if (max(nprev.r, nprev.g) - ns > 0.15 || ns - nprev.r > 0.15) {
            departNear = true;
          }
        }
      }
    }
  }
  let reject = max(depart1, arrive);
  var dec = textureLoad(decisionInTex, cp, 0);
  var guide = textureLoad(guideInTex, cp, 0);
  let inp = textureLoad(inputGcsTex, cp, 0);
  let isResurrected = dec.a * 255.0 >= 1.5;
  let wantsResurrect =
    !isResurrected &&
    params.resurrection.x != 0u &&
    share < 0.05 &&
    (depart1 > 0.25 || depart2 > 0.25 || (departNear && dec.r < 0.95));
  var resurrectedHere = false;
  if (wantsResurrect) {
    let res = textureLoad(resurrectedTex, cp, 0);
    if (res.a >= 0.0) {
      var errRes = 0.0;
      var errHist = 0.0;
      var validCount = 0u;
      for (var ry = -1; ry <= 1; ry = ry + 1) {
        for (var rx = -1; rx <= 1; rx = rx + 1) {
          let np = clamp(pixel + vec2<i32>(rx, ry), vec2<i32>(0), maxIn);
          if (tsrLoadShare(np, maxIn) >= 0.05) { continue; }
          let nr = textureLoad(resurrectedTex, np, 0);
          if (nr.a >= 0.0) {
            let ni = textureLoad(inputGcsTex, np, 0);
            let nh = textureLoad(historyGcsTex, np, 0);
            errRes = errRes + dot(abs(ni.rgb * ni.rgb - nr.rgb * nr.rgb), vec3<f32>(1.0));
            errHist = errHist + dot(abs(ni.rgb * ni.rgb - nh.rgb * nh.rgb), vec3<f32>(1.0));
            validCount = validCount + 1u;
          }
        }
      }
      let margin = select(0.0, 0.15 * f32(validCount) / 9.0, depart1 <= 0.25);
      if (validCount > 0u && errRes <= errHist + margin) {
        resurrectedHere = true;
        let bits = u32(dec.a * 255.0 + 0.5) | 2u;
        dec = vec4<f32>(1.0, 1.0, 0.0, f32(bits) * (1.0 / 255.0));
        guide = vec4<f32>(res.rgb, guide.a);
      }
    }
  }
  if (!isResurrected && !resurrectedHere && reject > 0.0) {
    dec.r = dec.r * (1.0 - reject);
    dec.g = dec.g * (1.0 - reject);
    dec.b = max(dec.b, reject);
    guide = vec4<f32>(mix(guide.rgb, inp.rgb, reject), guide.a);
  }
  return TsrTranslucentResponseOut(guide, dec, vec4<f32>(share, prev1, reject, 1.0));
}
`;

const WGSL_TSR_TRANSLUCENT_RESPONSE_COMPUTE = /* wgsl */ `
${WGSL_TSR_TRANSLUCENT_RESPONSE_COMMON}
@group(0) @binding(10) var guideOutTex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(11) var decisionOutTex: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(12) var responseOutTex: texture_storage_2d<rgba8unorm, write>;

@compute @workgroup_size(8, 8)
fn tsr_translucent_response(@builtin(global_invocation_id) id: vec3<u32>) {
  if (f32(id.x) >= params.inputSize.x || f32(id.y) >= params.inputSize.y) { return; }
  let pixel = vec2<i32>(id.xy);
  let out = evalTsrTranslucentResponse(pixel);
  textureStore(guideOutTex, pixel, out.guide);
  textureStore(decisionOutTex, pixel, out.decision);
  textureStore(responseOutTex, pixel, out.response);
}
`;

const WGSL_TSR_TRANSLUCENT_RESPONSE_FRAGMENT = /* wgsl */ `
${WGSL_TSR_TRANSLUCENT_RESPONSE_COMMON}
@vertex
fn tsr_fullscreen(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4<f32> {
  let x = f32(i32(idx & 1u) * 4 - 1);
  let y = f32(i32(idx >> 1u) * 4 - 1);
  return vec4<f32>(x, y, 0.0, 1.0);
}
@fragment
fn tsr_translucent_response_fragment(@builtin(position) pos: vec4<f32>) -> TsrTranslucentResponseOut {
  return evalTsrTranslucentResponse(vec2<i32>(pos.xy));
}
`;

const WGSL_TSR_SYNC_OPAQUE_EXPOSURE = /* wgsl */ `
@group(0) @binding(0) var<storage, read> eyeState: array<vec4<f32>>;
@group(0) @binding(1) var<storage, read_write> opaqueParams: array<vec4<f32>>;
@group(0) @binding(2) var<uniform> syncCfg: vec4<f32>;

@compute @workgroup_size(1)
fn sync_opaque_exposure() {
  let st = eyeState[0];
  let eyeValid = syncCfg.x > 0.5 && st.y > 0.5 && st.x == st.x && st.x > 0.0 && st.x < 1e20;
  let expVal = select(syncCfg.y, st.x, eyeValid);
  opaqueParams[0] = vec4<f32>(expVal, 0.0, 0.0, 0.0);
}
`;

// GPU-resident exposure sync into `TsrParams.flicker.z/w`, `TsrParams.resurrection.y`, and the
// 4-float per-view exposure history ring (`[hist0, hist1, resSlot0, resSlot1]`).
const WGSL_TSR_SYNC_PARAMS_EXPOSURE = /* wgsl */ `
@group(0) @binding(0) var<storage, read> eyeState: array<vec4<f32>>;
@group(0) @binding(1) var<storage, read_write> tsrParamsWords: array<u32>;
@group(0) @binding(2) var<storage, read_write> exposureHistory: array<f32>;
@group(0) @binding(3) var<uniform> syncCfg: vec4<u32>;

@compute @workgroup_size(1)
fn sync_tsr_exposure() {
  let flags = syncCfg.x;
  let useEye = (flags & 1u) != 0u;
  let historyValid = (flags & 2u) != 0u;
  let hasResSource = (flags & 4u) != 0u;
  let resStoreDue = (flags & 8u) != 0u;
  let readIdx = (flags >> 4u) & 1u;
  let writeIdx = (flags >> 5u) & 1u;
  let resSourceSlot = (flags >> 6u) & 1u;
  let resStoreSlot = (flags >> 7u) & 1u;
  let fallbackExp = bitcast<f32>(syncCfg.y);
  let st = eyeState[0];
  let eyeValid = useEye && st.y > 0.5 && st.x == st.x && st.x > 0.0 && st.x < 1e20;
  let currExp = select(fallbackExp, st.x, eyeValid);
  tsrParamsWords[22u] = bitcast<u32>(currExp);
  let prevStored = exposureHistory[readIdx];
  let prevValid = historyValid && prevStored == prevStored && prevStored > 0.0 && prevStored < 1e20;
  tsrParamsWords[23u] = bitcast<u32>(select(currExp, prevStored, prevValid));
  if (hasResSource) {
    let resStored = exposureHistory[2u + resSourceSlot];
    let resValid = resStored == resStored && resStored > 0.0 && resStored < 1e20;
    tsrParamsWords[77u] = bitcast<u32>(select(currExp, resStored, resValid));
  }
  exposureHistory[writeIdx] = currExp;
  if (resStoreDue) {
    exposureHistory[2u + resStoreSlot] = currExp;
  }
}
`;

function resolveTsrExposure(
  camera: KernelStandardCameraInput,
  exposureHint: number,
  eyeAdaptBuf: BufferId | undefined,
): { readonly useEyeAdapt: boolean; readonly fallbackExp: number } {
  const aeMode = camera.autoExposure?.mode;
  const isAuto = aeMode !== undefined && aeMode !== 'manual';
  const fallbackExp = isAuto
    ? (camera.autoExposure?.fallback ?? camera.exposure ?? exposureHint)
    : (camera.exposure ?? exposureHint);
  return {
    useEyeAdapt: isAuto && eyeAdaptBuf !== undefined && eyeAdaptBuf !== 0,
    fallbackExp: Math.max(0.001, fallbackExp),
  };
}

export function tsrHalton(index: number, base: number): number {
  let result = 0;
  let f = 1 / base;
  let i = Math.max(1, index | 0);
  while (i > 0) {
    result += f * (i % base);
    i = Math.floor(i / base);
    f /= base;
  }
  return result;
}

export { resolveRenderScaledExtent };

/** Matches `packages/render/src/temporal/view.ts::temporalJitterSampleCount('tsr', scale)`. */
export function tsrJitterSampleCount(renderScale: number): number {
  const frac = Math.max(0.5, Math.min(1.0, renderScale));
  const target = Math.round(8 * Math.max(1, 1 / (frac * frac)));
  for (const p of FIRST_PRIMES) {
    if (p >= target) return p;
  }
  return 61;
}

/** Computes Halton(2, 3) subpixel jitter in input pixels `[-0.5, +0.5]` and NDC `[-1/W, +1/W]`. */
export function computeTsrJitter(
  frameIndex: number,
  renderWidth: number,
  renderHeight: number,
  renderScale: number,
  outNdc: [number, number],
  outPixels?: [number, number],
  usePrimePeriod = true,
): void {
  const frac = Math.max(0.5, Math.min(1.0, renderScale));
  const period = usePrimePeriod
    ? tsrJitterSampleCount(frac)
    : Math.round(8 * Math.max(1, 1 / (frac * frac)));
  const sampleIdx = (frameIndex % period) + 1;
  const jxPx = tsrHalton(sampleIdx, 2) - 0.5;
  const jyPx = tsrHalton(sampleIdx, 3) - 0.5;
  if (outPixels !== undefined) {
    outPixels[0] = jxPx;
    outPixels[1] = jyPx;
  }
  // WebGPU NDC: +X right, +Y up (inverse of pixel +Y down)
  outNdc[0] = (jxPx * 2) / Math.max(1, renderWidth);
  outNdc[1] = (-jyPx * 2) / Math.max(1, renderHeight);
}

/**
 * Applies subpixel Halton(2,3) jitter to a camera's projection & viewProj matrices
 * (preserving `unjitteredViewProj` and `jitterNdc` for TAA, TSR & Lumen HWRT reprojection).
 */
export function applyTsrJitterToCamera(
  camera: KernelStandardCameraInput,
  frameIndex: number,
  renderWidth: number,
  renderHeight: number,
  renderScale: number,
  usePrimePeriod = true,
): KernelStandardCameraInput {
  const ndc: [number, number] = [0, 0];
  computeTsrJitter(
    frameIndex,
    renderWidth,
    renderHeight,
    renderScale,
    ndc,
    undefined,
    usePrimePeriod,
  );
  const unjitteredVp = new Float32Array(camera.viewProj);
  const jitteredVp = new Float32Array(camera.viewProj);
  const jx = ndc[0];
  const jy = ndc[1];
  for (let col = 0; col < 4; col++) {
    const base = col * 4;
    const wRow = jitteredVp[base + 3] ?? 0;
    jitteredVp[base] = (jitteredVp[base] ?? 0) + jx * wRow;
    jitteredVp[base + 1] = (jitteredVp[base + 1] ?? 0) + jy * wRow;
  }
  let jitteredProj = camera.proj;
  if (camera.proj !== undefined && camera.proj.length >= 16) {
    jitteredProj = new Float32Array(camera.proj);
    for (let col = 0; col < 4; col++) {
      const base = col * 4;
      const wRow = jitteredProj[base + 3] ?? 0;
      jitteredProj[base] = (jitteredProj[base] ?? 0) + jx * wRow;
      jitteredProj[base + 1] = (jitteredProj[base + 1] ?? 0) + jy * wRow;
    }
  }
  return {
    ...camera,
    viewProj: jitteredVp,
    ...(jitteredProj === undefined ? {} : { proj: jitteredProj }),
    unjitteredViewProj: unjitteredVp,
    jitterNdc: ndc,
  };
}

function mat4Identity(out: Float32Array): Float32Array {
  out.fill(0);
  out[0] = 1;
  out[5] = 1;
  out[10] = 1;
  out[15] = 1;
  return out;
}

function mat4Multiply(out: Float32Array, a: ArrayLike<number>, b: ArrayLike<number>): Float32Array {
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4] ?? 0;
    const b1 = b[col * 4 + 1] ?? 0;
    const b2 = b[col * 4 + 2] ?? 0;
    const b3 = b[col * 4 + 3] ?? 0;
    for (let row = 0; row < 4; row++) {
      out[col * 4 + row] =
        (a[row] ?? 0) * b0 +
        (a[4 + row] ?? 0) * b1 +
        (a[8 + row] ?? 0) * b2 +
        (a[12 + row] ?? 0) * b3;
    }
  }
  return out;
}

function clipToClip(
  out: Float32Array,
  invBuf: Float32Array,
  tmpBuf: Float32Array,
  current: ArrayLike<number> | undefined,
  other: ArrayLike<number> | undefined,
  translation?: readonly [number, number, number],
): Float32Array {
  if (current === undefined || other === undefined || !kernelMat4Invert(current, invBuf)) {
    return mat4Identity(out);
  }
  if (translation !== undefined) {
    // T(t) * invBuf: add t * row3 of invBuf into rows 0, 1, 2
    const tx = translation[0];
    const ty = translation[1];
    const tz = translation[2];
    for (let col = 0; col < 4; col++) {
      const base = col * 4;
      const w = invBuf[base + 3] ?? 0;
      tmpBuf[base] = (invBuf[base] ?? 0) + tx * w;
      tmpBuf[base + 1] = (invBuf[base + 1] ?? 0) + ty * w;
      tmpBuf[base + 2] = (invBuf[base + 2] ?? 0) + tz * w;
      tmpBuf[base + 3] = w;
    }
    return mat4Multiply(out, other, tmpBuf);
  }
  return mat4Multiply(out, other, invBuf);
}

function computeFlickerTerms(deltaSeconds: number, width: number) {
  const refreshToCap = deltaSeconds > 0 ? deltaSeconds * TAA_FLICKER_FRAME_RATE_CAP : 1;
  const period = TAA_FLICKER_PERIOD / Math.max(refreshToCap, 1);
  return {
    invThreshold: 1 - (1 - TAA_FLICKER_MIN_BLEND) ** period,
    invMaxParallax: 1 / (refreshToCap * TAA_FLICKER_MAX_PARALLAX_VELOCITY * (width / 1920)),
  };
}

interface ResurrectionSlot {
  guideTex: TextureId | undefined;
  colorTex: TextureId | undefined;
  width: number;
  height: number;
  guideWidth: number;
  guideHeight: number;
  readonly viewProjection: Float32Array;
  storedAt: number | undefined;
  fromReset: boolean;
  inputWidth: number;
  inputHeight: number;
  exposure: number;
}

function makeResurrectionSlot(): ResurrectionSlot {
  return {
    guideTex: undefined,
    colorTex: undefined,
    width: 0,
    height: 0,
    guideWidth: 0,
    guideHeight: 0,
    viewProjection: new Float32Array(16),
    storedAt: undefined,
    fromReset: false,
    inputWidth: 0,
    inputHeight: 0,
    exposure: 1,
  };
}

function resurrectionAge(frame: number, slot: ResurrectionSlot): number {
  return slot.storedAt === undefined ? Number.POSITIVE_INFINITY : frame - slot.storedAt;
}

function pickStoreSlot(frame: number, slots: readonly [ResurrectionSlot, ResurrectionSlot]): 0 | 1 {
  return resurrectionAge(frame, slots[0]) >= resurrectionAge(frame, slots[1]) ? 0 : 1;
}

function pickSourceSlot(
  frame: number,
  slots: readonly [ResurrectionSlot, ResurrectionSlot],
  inW: number,
  inH: number,
  reset: boolean,
): 0 | 1 | undefined {
  if (reset) return undefined;
  let source: 0 | 1 | undefined;
  for (const idx of [0, 1] as const) {
    const slot = slots[idx];
    if (
      slot.storedAt === undefined ||
      resurrectionAge(frame, slot) < TSR_RESURRECTION_MIN_AGE ||
      slot.inputWidth !== inW ||
      slot.inputHeight !== inH
    ) {
      continue;
    }
    if (source === undefined) {
      source = idx;
      continue;
    }
    const prev = slots[source];
    if (prev.fromReset && !slot.fromReset) {
      source = idx;
    } else if (
      prev.fromReset === slot.fromReset &&
      resurrectionAge(frame, slot) > resurrectionAge(frame, prev)
    ) {
      source = idx;
    }
  }
  return source;
}

function isStoreDue(
  frame: number,
  slots: readonly [ResurrectionSlot, ResurrectionSlot],
  reset: boolean,
  interval: number,
): boolean {
  if (reset) return true;
  const newest = Math.min(resurrectionAge(frame, slots[0]), resurrectionAge(frame, slots[1]));
  return newest >= interval;
}

interface PendingResurrectionStore {
  readonly slot: 0 | 1;
  readonly viewProjection: Float32Array;
  readonly inputWidth: number;
  readonly inputHeight: number;
  readonly exposure: number;
  readonly reset: boolean;
}

export interface TsrResurrectionInspection {
  readonly enabled: boolean;
  /** Snapshots that currently hold a frame. */
  readonly snapshots: number;
  /** Bytes held by the snapshot textures. */
  readonly bytes: number;
  readonly captures: number;
}

export interface TsrKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly historyPool?: TemporalHistoryPool | undefined;
  /** Internal render scale in `[0.5, 1.0]` (default `1.0`). */
  readonly renderScale?: number | undefined;
  /** Maximum accumulated sample count (default `16`). */
  readonly historySamples?: number | undefined;
  /** YCoCg neighborhood clamp gamma (default `1.35`). */
  readonly varianceGamma?: number | undefined;
  /** Exposure hint when camera exposure is unspecified (default `1.0`). */
  readonly exposureHint?: number | undefined;
  /** Whether persistent resurrection snapshots are enabled (default `true`). */
  readonly resurrection?: boolean | undefined;
  /** Committed frames between persistent resurrection snapshots (UE5 prime default `31`). */
  readonly resurrectionInterval?: number | undefined;
  /** Optional provider returning the GPU EyeAdaptationBuffer (`vec4<f32>`). */
  readonly eyeAdaptationSource?: (() => BufferId | undefined) | undefined;
  /** Optional provider returning the authoritative `View` 1408B UBO from `scene-velocity-feature`. */
  readonly sceneVelocityProvider?: (() => TaaSceneVelocitySource | undefined) | undefined;
  /** When true, emit fused half-res HDR output from `tsr_reconstruct` into `targets.extras.postSceneColorHalf`. */
  readonly emitHalfOutput?: boolean | undefined;
  /** When false (e.g. WebGL2), runs the 15-pass raster fragment TSR fallback instead of compute + storage textures. */
  readonly supportsCompute?: boolean | undefined;
  readonly enabled?: boolean | undefined;
}

export interface TsrKernelFeatureHandle {
  /** Pre-transparent feature capturing `tsr-opaque-guide` before fog and translucency mutate scene color. */
  readonly opaqueFeature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  setRenderScale(scale: number): void;
  getRenderScale(): number;
  setExposureHint(exposure: number): void;
  setEyeAdaptationSource(source: (() => BufferId | undefined) | undefined): void;
  setSceneVelocityProvider(provider: (() => TaaSceneVelocitySource | undefined) | undefined): void;
  setEmitHalfOutput(emit: boolean): boolean;
  setActiveViewKey(viewKey: string): void;
  inspectResurrection(): TsrResurrectionInspection;
  resetHistory(): void;
  dispose(): void;
}

function deriveGroup0LayoutFromWgsl(code: string): KernelBindGroupLayoutEntry[] {
  const entries: KernelBindGroupLayoutEntry[] = [];
  const re = /@group\(0\)\s*@binding\((\d+)\)\s*var(?:<([^>]+)>)?\s+\w+\s*:\s*([^;]+);/g;
  for (let m = re.exec(code); m !== null; m = re.exec(code)) {
    const binding = Number(m[1]);
    const addr = (m[2] ?? '').trim();
    const ty = (m[3] ?? '').trim();
    if (addr.startsWith('uniform')) {
      entries.push({ binding, buffer: { type: 'uniform' } });
    } else if (addr.startsWith('storage')) {
      entries.push({
        binding,
        buffer: { type: addr.includes('read_write') ? 'storage' : 'read-only-storage' },
      });
    } else if (ty === 'sampler') {
      entries.push({ binding, sampler: { type: 'filtering' } });
    } else if (ty === 'sampler_comparison') {
      entries.push({ binding, sampler: { type: 'comparison' } });
    } else if (ty.startsWith('texture_storage_2d<')) {
      const inner = ty.slice('texture_storage_2d<'.length, ty.indexOf('>'));
      const format = inner.split(',')[0]?.trim() as GPUTextureFormat;
      entries.push({
        binding,
        storageTexture: { access: 'write-only', format, viewDimension: '2d' },
      });
    } else if (ty.startsWith('texture_depth_multisampled_2d')) {
      entries.push({
        binding,
        texture: { sampleType: 'depth', viewDimension: '2d', multisampled: true },
      });
    } else if (ty.startsWith('texture_depth_2d')) {
      entries.push({ binding, texture: { sampleType: 'depth', viewDimension: '2d' } });
    } else if (ty.startsWith('texture_2d<u32>')) {
      entries.push({ binding, texture: { sampleType: 'uint', viewDimension: '2d' } });
    } else {
      entries.push({ binding, texture: { sampleType: 'float', viewDimension: '2d' } });
    }
  }
  entries.sort((a, b) => a.binding - b.binding);
  return entries;
}

function registerTsrShaders(
  assets: KernelOwnedAssetApi,
  name: string,
  useCompute: boolean,
  hdrFormat: GPUTextureFormat,
): Result<
  {
    readonly opaque: ShaderProgramId;
    readonly dilate: ShaderProgramId;
    readonly analyze: ShaderProgramId;
    readonly resurrectGuide: ShaderProgramId;
    readonly moireClamp: ShaderProgramId;
    readonly moireMeasure: ShaderProgramId;
    readonly moireUpdate: ShaderProgramId;
    readonly moireHistory: ShaderProgramId;
    readonly clamp: ShaderProgramId;
    readonly measure: ShaderProgramId;
    readonly resurrectClamp: ShaderProgramId;
    readonly resurrectMeasure: ShaderProgramId;
    readonly reject: ShaderProgramId;
    readonly spatial: ShaderProgramId;
    readonly reconstruct: ShaderProgramId;
    readonly reconstructHalf: ShaderProgramId;
    readonly reconstructFull: ShaderProgramId;
    readonly reconstructFullHalf: ShaderProgramId;
    readonly syncOpaqueExposure: ShaderProgramId | undefined;
    readonly syncTsrExposure: ShaderProgramId | undefined;
    readonly all: readonly ShaderProgramId[];
  },
  KernelError
> {
  const computeSpecs = [
    ['opaque', TSR_OPAQUE_WGSL, 'tsr_measure_opaque'],
    ['dilate', TSR_DILATE_VELOCITY_WGSL, 'tsr_dilate'],
    ['analyze', TSR_ANALYZE_WGSL, 'tsr_analyze'],
    ['resurrectGuide', TSR_RESURRECT_GUIDE_WGSL, 'tsr_resurrect_guide'],
    ['moireClamp', TSR_MOIRE_CLAMP_WGSL, 'tsr_moire_clamp'],
    ['moireMeasure', TSR_MOIRE_MEASURE_WGSL, 'tsr_moire_measure'],
    ['moireUpdate', TSR_MOIRE_UPDATE_WGSL, 'tsr_moire_update'],
    ['moireHistory', TSR_MOIRE_HISTORY_WGSL, 'tsr_moire_history'],
    ['clamp', TSR_CLAMP_WGSL, 'tsr_clamp'],
    ['measure', TSR_MEASURE_WGSL, 'tsr_measure'],
    ['resurrectClamp', TSR_RESURRECT_CLAMP_WGSL, 'tsr_clamp'],
    ['resurrectMeasure', TSR_RESURRECT_MEASURE_WGSL, 'tsr_resurrect_measure'],
    ['reject', TSR_REJECT_WGSL, 'tsr_reject'],
    ['spatial', TSR_SPATIAL_WGSL, 'tsr_spatial'],
    ['reconstruct', TSR_RECONSTRUCT_LEAN_WGSL, 'tsr_reconstruct'],
    ['reconstructHalf', TSR_RECONSTRUCT_LEAN_HALF_WGSL, 'tsr_reconstruct'],
    ['reconstructFull', TSR_RECONSTRUCT_WGSL, 'tsr_reconstruct'],
    ['reconstructFullHalf', TSR_RECONSTRUCT_HALF_WGSL, 'tsr_reconstruct'],
    ['syncOpaqueExposure', WGSL_TSR_SYNC_OPAQUE_EXPOSURE, 'sync_opaque_exposure'],
    ['syncTsrExposure', WGSL_TSR_SYNC_PARAMS_EXPOSURE, 'sync_tsr_exposure'],
  ] as const;

  const rasterSpecs: readonly (readonly [string, string, string, readonly GPUTextureFormat[]])[] = [
    ['opaque', TSR_OPAQUE_FRAGMENT_WGSL, 'tsr_measure_opaque_fragment', ['rgba8unorm']],
    [
      'dilate',
      TSR_DILATE_FRAGMENT_VELOCITY_WGSL,
      'tsr_dilate_fragment',
      ['rgba16float', 'rgba8unorm'],
    ],
    [
      'analyze',
      TSR_ANALYZE_FRAGMENT_WGSL,
      'tsr_analyze_fragment',
      ['rgba16float', 'rgba16float', 'rgba16float', 'rgba8unorm'],
    ],
    [
      'resurrectGuide',
      TSR_RESURRECT_GUIDE_FRAGMENT_WGSL,
      'tsr_resurrect_guide_fragment',
      ['rgba16float'],
    ],
    ['moireClamp', TSR_MOIRE_CLAMP_FRAGMENT_WGSL, 'tsr_moire_clamp_fragment', ['rgba16float']],
    [
      'moireMeasure',
      TSR_MOIRE_MEASURE_FRAGMENT_WGSL,
      'tsr_moire_measure_fragment',
      ['rgba16float'],
    ],
    ['moireUpdate', TSR_MOIRE_UPDATE_FRAGMENT_WGSL, 'tsr_moire_update_fragment', ['rgba16float']],
    [
      'moireHistory',
      TSR_MOIRE_HISTORY_FRAGMENT_WGSL,
      'tsr_moire_history_fragment',
      ['rgba16float', 'rgba16float'],
    ],
    ['clamp', TSR_CLAMP_FRAGMENT_WGSL, 'tsr_clamp_fragment', ['rgba16float', 'rgba16float']],
    ['measure', TSR_MEASURE_FRAGMENT_WGSL, 'tsr_measure_fragment', ['rgba16float', 'rgba16float']],
    [
      'resurrectClamp',
      TSR_RESURRECT_CLAMP_FRAGMENT_WGSL,
      'tsr_clamp_fragment',
      ['rgba16float', 'rgba16float'],
    ],
    [
      'resurrectMeasure',
      TSR_RESURRECT_MEASURE_FRAGMENT_WGSL,
      'tsr_resurrect_measure_fragment',
      ['rgba16float', 'rgba16float'],
    ],
    ['reject', TSR_REJECT_FRAGMENT_WGSL, 'tsr_reject_fragment', ['rgba16float', 'rgba8unorm']],
    ['spatial', TSR_SPATIAL_FRAGMENT_WGSL, 'tsr_spatial_fragment', ['rgba8unorm']],
    [
      'reconstruct',
      TSR_RECONSTRUCT_FRAGMENT_WGSL,
      'tsr_reconstruct_fragment',
      [hdrFormat, 'rgba16float', 'rgba8unorm'],
    ],
  ];

  const created: ShaderProgramId[] = [];
  const map: Record<string, ShaderProgramId> = {};
  if (useCompute) {
    for (const [key, code, entry] of computeSpecs) {
      const res = assets.registerShaderProgram({
        code,
        computeEntryPoint: entry,
        layoutFamilyId: 0,
        bindGroupLayouts: [deriveGroup0LayoutFromWgsl(code)],
        label: `${name}.${key}`,
      });
      if (!res.ok) {
        for (const id of created) assets.destroyShaderProgram(id);
        return res;
      }
      created.push(res.value);
      map[key] = res.value;
    }
  } else {
    for (const [key, code, entry, colorFormats] of rasterSpecs) {
      const res = assets.registerShaderProgram({
        code,
        vertexEntryPoint: 'tsr_fullscreen',
        fragmentEntryPoint: entry,
        layoutFamilyId: 0,
        bindGroupLayouts: [deriveGroup0LayoutFromWgsl(code)],
        colorFormats,
        label: `${name}.${key}.raster`,
      });
      if (!res.ok) {
        for (const id of created) assets.destroyShaderProgram(id);
        return res;
      }
      created.push(res.value);
      map[key] = res.value;
    }
    const rasterReconstruct = map.reconstruct ?? (0 as ShaderProgramId);
    map.reconstructHalf = rasterReconstruct;
    map.reconstructFull = rasterReconstruct;
    map.reconstructFullHalf = rasterReconstruct;
  }
  const req = (k: string): ShaderProgramId => map[k] ?? (0 as ShaderProgramId);
  return ok({
    opaque: req('opaque'),
    dilate: req('dilate'),
    analyze: req('analyze'),
    resurrectGuide: req('resurrectGuide'),
    moireClamp: req('moireClamp'),
    moireMeasure: req('moireMeasure'),
    moireUpdate: req('moireUpdate'),
    moireHistory: req('moireHistory'),
    clamp: req('clamp'),
    measure: req('measure'),
    resurrectClamp: req('resurrectClamp'),
    resurrectMeasure: req('resurrectMeasure'),
    reject: req('reject'),
    spatial: req('spatial'),
    reconstruct: req('reconstruct'),
    reconstructHalf: req('reconstructHalf'),
    reconstructFull: req('reconstructFull'),
    reconstructFullHalf: req('reconstructFullHalf'),
    syncOpaqueExposure: map.syncOpaqueExposure,
    syncTsrExposure: map.syncTsrExposure,
    all: created,
  });
}

export function createTsrKernelFeature(
  assets: KernelOwnedAssetApi,
  options: TsrKernelFeatureOptions = {},
): Result<TsrKernelFeatureHandle, KernelError> {
  const name = options.name ?? 'kernel.tsr';
  const stage: KernelRenderFeatureStage = options.stage ?? 'before-post';
  const hdrFormat: GPUTextureFormat = options.hdrFormat ?? 'rgba16float';
  const useCompute = options.supportsCompute !== false;
  const historyUsage = useCompute ? STORAGE_HISTORY_USAGE : RASTER_HISTORY_USAGE;
  const ownsPool = options.historyPool === undefined;
  const historyPool = options.historyPool ?? new TemporalHistoryPool(assets);

  const shadersRes = registerTsrShaders(assets, name, useCompute, hdrFormat);
  if (!shadersRes.ok) {
    if (ownsPool) historyPool.dispose();
    return shadersRes;
  }
  const shaders = shadersRes.value;
  let translucentResponseShader: ShaderProgramId | undefined;
  const ensureTranslucentResponseShader = (): Result<ShaderProgramId, KernelError> => {
    if (translucentResponseShader !== undefined) return ok(translucentResponseShader);
    const res = useCompute
      ? assets.registerShaderProgram({
          code: WGSL_TSR_TRANSLUCENT_RESPONSE_COMPUTE,
          computeEntryPoint: 'tsr_translucent_response',
          layoutFamilyId: 0,
          bindGroupLayouts: [deriveGroup0LayoutFromWgsl(WGSL_TSR_TRANSLUCENT_RESPONSE_COMPUTE)],
          label: `${name}.translucentResponse`,
        })
      : assets.registerShaderProgram({
          code: WGSL_TSR_TRANSLUCENT_RESPONSE_FRAGMENT,
          vertexEntryPoint: 'tsr_fullscreen',
          fragmentEntryPoint: 'tsr_translucent_response_fragment',
          layoutFamilyId: 0,
          bindGroupLayouts: [deriveGroup0LayoutFromWgsl(WGSL_TSR_TRANSLUCENT_RESPONSE_FRAGMENT)],
          colorFormats: ['rgba16float', 'rgba8unorm', 'rgba8unorm'],
          label: `${name}.translucentResponse.raster`,
        });
    if (!res.ok) return res;
    translucentResponseShader = res.value;
    return res;
  };

  const samplerRes = assets.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    label: `${name}.linear`,
  });
  if (!samplerRes.ok) {
    for (const id of shaders.all) assets.destroyShaderProgram(id);
    if (ownsPool) historyPool.dispose();
    return samplerRes;
  }
  const linearSampler: SamplerId = samplerRes.value;

  let sceneVelocityProvider = options.sceneVelocityProvider;
  let eyeAdaptationSource = options.eyeAdaptationSource;
  let emitHalfOutput = options.emitHalfOutput === true;
  let renderScale = Math.max(0.5, Math.min(1.0, options.renderScale ?? 1.0));
  let exposureHint = Math.max(0.1, options.exposureHint ?? 1.0);
  const resurrection = options.resurrection ?? true;
  let resurrectionCaptures = 0;
  const resurrectionInterval = Math.max(
    2,
    Math.trunc(options.resurrectionInterval ?? TSR_RESURRECTION_INTERVAL),
  );
  let activeViewKey = '';

  let dummyEyeAdaptBuf: BufferId | undefined;
  const ensureDummyEyeAdaptBuf = (): BufferId => {
    if (dummyEyeAdaptBuf !== undefined) return dummyEyeAdaptBuf;
    const res = assets.createBuffer(
      {
        size: 16,
        usage: GPU_BUF_STORAGE | GPU_BUF_COPY_DST | GPU_BUF_COPY_SRC,
        label: `${name}.dummy-eye-adapt`,
      },
      new Uint8Array(16),
    );
    dummyEyeAdaptBuf = res.ok ? res.value : (0 as BufferId);
    return dummyEyeAdaptBuf;
  };
  const resolveEyeAdaptRaw = (): BufferId | undefined => {
    const buf = eyeAdaptationSource?.();
    return buf !== undefined && buf !== 0 ? buf : undefined;
  };
  const resolveEyeAdaptBuf = (): BufferId => resolveEyeAdaptRaw() ?? ensureDummyEyeAdaptBuf();

  interface TsrViewState {
    readonly viewKey: string;
    readonly colorKey: string;
    readonly stabKey: string;
    readonly dilatedKey: string;
    readonly guideKey: string;
    readonly moireKey: string;
    readonly responseKey: string;
    readonly labelSuffix: string;
    readonly resurrectionSlots: [ResurrectionSlot, ResurrectionSlot];
    resurrectionFrame: number;
    pendingResurrection: PendingResurrectionStore | undefined;
    readonly prevUnjitteredVp: Float32Array;
    readonly prevCamPos: [number, number, number];
    readonly prevJitterUv: [number, number];
    hasPrevVp: boolean;
    prevInputW: number;
    prevInputH: number;
    prevGuideExposure: number;
    exposureParity: 0 | 1;
    hadGpuExposure: boolean;
    tsrFrameIndex: number;
    opaqueParamsBuf: BufferId | undefined;
    tsrParamsBuf: BufferId | undefined;
    exposureHistoryBuf: BufferId | undefined;
  }

  const viewStates = new Map<string, TsrViewState>();

  const getViewState = (viewKey: string): TsrViewState => {
    let st = viewStates.get(viewKey);
    if (st !== undefined) return st;
    const suffix = viewKey.length > 0 ? `${viewKey}-` : '';
    const keyPrefix = viewKey.length > 0 ? `${name}.${viewKey}` : name;
    st = {
      viewKey,
      colorKey: `${keyPrefix}.color-history`,
      stabKey: `${keyPrefix}.stab-history`,
      dilatedKey: `${keyPrefix}.dilated-history`,
      guideKey: `${keyPrefix}.guide-history`,
      moireKey: `${keyPrefix}.moire-history`,
      responseKey: `${keyPrefix}.response-history`,
      labelSuffix: suffix,
      resurrectionSlots: [makeResurrectionSlot(), makeResurrectionSlot()],
      resurrectionFrame: 0,
      pendingResurrection: undefined,
      prevUnjitteredVp: new Float32Array(16),
      prevCamPos: [0, 0, 0],
      prevJitterUv: [0, 0],
      hasPrevVp: false,
      prevInputW: 0,
      prevInputH: 0,
      prevGuideExposure: 1,
      exposureParity: 0,
      hadGpuExposure: false,
      tsrFrameIndex: 0,
      opaqueParamsBuf: undefined,
      tsrParamsBuf: undefined,
      exposureHistoryBuf: undefined,
    };
    viewStates.set(viewKey, st);
    return st;
  };

  const ensureViewGpuBuffers = (
    vs: TsrViewState,
  ): {
    readonly opaqueParamsBuf: BufferId;
    readonly tsrParamsBuf: BufferId;
    readonly exposureHistoryBuf: BufferId;
  } => {
    if (vs.opaqueParamsBuf === undefined) {
      const res = assets.createBuffer(
        {
          size: 16,
          usage: GPU_BUF_UNIFORM | GPU_BUF_STORAGE | GPU_BUF_COPY_DST | GPU_BUF_COPY_SRC,
          label: `${name}.${vs.labelSuffix}opaque-params`,
        },
        new Uint8Array(new Float32Array([1, 0, 0, 0]).buffer),
      );
      vs.opaqueParamsBuf = res.ok ? res.value : (0 as BufferId);
    }
    if (vs.tsrParamsBuf === undefined) {
      const res = assets.createBuffer(
        {
          size: TSR_PARAMS_BYTES,
          usage: GPU_BUF_UNIFORM | GPU_BUF_STORAGE | GPU_BUF_COPY_DST | GPU_BUF_COPY_SRC,
          label: `${name}.${vs.labelSuffix}params`,
        },
        new Uint8Array(TSR_PARAMS_BYTES),
      );
      vs.tsrParamsBuf = res.ok ? res.value : (0 as BufferId);
    }
    if (vs.exposureHistoryBuf === undefined) {
      const res = assets.createBuffer(
        {
          size: 16,
          usage: GPU_BUF_STORAGE | GPU_BUF_COPY_DST | GPU_BUF_COPY_SRC,
          label: `${name}.${vs.labelSuffix}exposure-history`,
        },
        new Uint8Array(new Float32Array([1, 1, 1, 1]).buffer),
      );
      vs.exposureHistoryBuf = res.ok ? res.value : (0 as BufferId);
    }
    return {
      opaqueParamsBuf: vs.opaqueParamsBuf,
      tsrParamsBuf: vs.tsrParamsBuf,
      exposureHistoryBuf: vs.exposureHistoryBuf,
    };
  };

  // Fallback zeroed r32uint velocity texture when scene-velocity-feature is not installed
  let fallbackVelTex: TextureId | undefined;
  let fallbackVelW = 0;
  let fallbackVelH = 0;
  // Shared 1x1 converged-validity texture for resurrected history metadata (1.0 in R)
  let resurrectionValidityTex: TextureId | undefined;

  const ensureResurrectionValidityTex = (): TextureId => {
    if (resurrectionValidityTex !== undefined) return resurrectionValidityTex;
    const res = assets.createTexture(
      {
        width: 1,
        height: 1,
        format: TEXTURE_FORMAT_RGBA8_UNORM,
        usage: 0x02 | 0x04, // COPY_DST | TEXTURE_BINDING
        label: `${name}.resurrection-validity`,
      },
      new Uint8Array([255, 0, 0, 255]),
    );
    resurrectionValidityTex = res.ok ? res.value : undefined;
    return resurrectionValidityTex ?? (0 as never);
  };

  const destroyResurrectionSlot = (slot: ResurrectionSlot) => {
    if (slot.guideTex !== undefined) assets.destroyTexture(slot.guideTex);
    if (slot.colorTex !== undefined) assets.destroyTexture(slot.colorTex);
    slot.guideTex = undefined;
    slot.colorTex = undefined;
    slot.width = 0;
    slot.height = 0;
    slot.guideWidth = 0;
    slot.guideHeight = 0;
    slot.storedAt = undefined;
  };

  const ensureResurrectionSlot = (
    vs: TsrViewState,
    slotIndex: 0 | 1,
    width: number,
    height: number,
    guideWidth: number,
    guideHeight: number,
  ): void => {
    const slot = vs.resurrectionSlots[slotIndex];
    if (
      slot.guideTex !== undefined &&
      slot.colorTex !== undefined &&
      slot.width === width &&
      slot.height === height &&
      slot.guideWidth === guideWidth &&
      slot.guideHeight === guideHeight
    ) {
      return;
    }
    destroyResurrectionSlot(slot);
    const guideZeros = new Uint8Array(guideWidth * guideHeight * 8);
    const colorZeros = new Uint8Array(width * height * 8);
    const gRes = assets.createTexture(
      {
        width: guideWidth,
        height: guideHeight,
        format: TEXTURE_FORMAT_RGBA16_FLOAT,
        usage: RESURRECTION_SLOT_USAGE,
        label: `tsr-resurrection-${vs.labelSuffix}slot${slotIndex}-guide`,
      },
      guideZeros,
    );
    const cRes = assets.createTexture(
      {
        width,
        height,
        format: TEXTURE_FORMAT_RGBA16_FLOAT,
        usage: RESURRECTION_SLOT_USAGE,
        label: `tsr-resurrection-${vs.labelSuffix}slot${slotIndex}-color`,
      },
      colorZeros,
    );
    if (gRes.ok && cRes.ok) {
      slot.guideTex = gRes.value;
      slot.colorTex = cRes.value;
      slot.width = width;
      slot.height = height;
      slot.guideWidth = guideWidth;
      slot.guideHeight = guideHeight;
    } else {
      if (gRes.ok) assets.destroyTexture(gRes.value);
      if (cRes.ok) assets.destroyTexture(cRes.value);
    }
  };

  const ensureFallbackVelTex = (width: number, height: number): TextureId => {
    if (fallbackVelTex !== undefined && fallbackVelW === width && fallbackVelH === height) {
      return fallbackVelTex;
    }
    if (fallbackVelTex !== undefined) assets.destroyTexture(fallbackVelTex);
    const res = assets.createTexture(
      {
        width,
        height,
        format: TEXTURE_FORMAT_R32_UINT,
        usage: 0x02 | 0x04, // COPY_DST | TEXTURE_BINDING
        label: `${name}.fallback-velocity`,
      },
      new Uint8Array(width * height * 4),
    );
    fallbackVelTex = res.ok ? res.value : undefined;
    fallbackVelW = width;
    fallbackVelH = height;
    return fallbackVelTex ?? (0 as never);
  };

  // Scratch buffers for 320B TsrParams, 16B opaqueParams, 16B sync configs, and fallback 1408B View UBO
  const paramsBuf = new ArrayBuffer(TSR_PARAMS_BYTES);
  const paramsF32 = new Float32Array(paramsBuf);
  const paramsU32 = new Uint32Array(paramsBuf);
  const paramsBytes = new Uint8Array(paramsBuf);
  const opaqueF32 = new Float32Array(4);
  const opaqueBytes = new Uint8Array(opaqueF32.buffer);
  const syncOpaqueF32 = new Float32Array(4);
  const syncOpaqueBytes = new Uint8Array(syncOpaqueF32.buffer);
  const syncTsrU32 = new Uint32Array(4);
  const syncTsrBytes = new Uint8Array(syncTsrU32.buffer);
  const seedHistoryF32 = new Float32Array(4);
  const seedHistoryBytes = new Uint8Array(seedHistoryF32.buffer);
  const fallbackViewF32 = new Float32Array(SCENE_VELOCITY_VIEW_BYTES / 4);
  const fallbackViewBytes = new Uint8Array(fallbackViewF32.buffer);
  const matScratchA = new Float32Array(16);
  const matScratchB = new Float32Array(16);
  const matScratchC = new Float32Array(16);
  const f32BitsF = new Float32Array(1);
  const f32BitsU = new Uint32Array(f32BitsF.buffer);

  // Helper that installs `tsr-measure-opaque` (plus optional GPU eye-adaptation exposure sync)
  // onto any graph builder — used by `opaqueFeature` (`before-transparent`) and as an inline
  // fallback if a caller registers only `feature` without `opaqueFeature`.
  const installOpaqueMeasurePasses = (
    builder: Parameters<KernelRenderFeature<KernelStandardPipelineFrame>['install']>[0],
    srcColor: KernelGraphTextureHandle,
    opaqueGuide: KernelGraphTextureHandle,
    labelPrefix: string,
  ): Result<void, KernelError> => {
    let opaqueInW = 1;
    let opaqueInH = 1;
    let opaqueBg: BindingSetId = 0 as BindingSetId;
    let syncOpaqueBg: BindingSetId = 0 as BindingSetId;

    if (useCompute && shaders.syncOpaqueExposure !== undefined) {
      const eyeBufRes = builder.importBuffer(`${labelPrefix}.eye-adapt`, () =>
        resolveEyeAdaptBuf(),
      );
      if (!eyeBufRes.ok) return eyeBufRes;
      const opaqueParamsRes = builder.importBuffer(
        `${labelPrefix}.opaque-params`,
        () => ensureViewGpuBuffers(getViewState(activeViewKey)).opaqueParamsBuf,
      );
      if (!opaqueParamsRes.ok) return opaqueParamsRes;
      const eyeBufHandle: KernelGraphBufferHandle = eyeBufRes.value;
      const opaqueParamsHandle: KernelGraphBufferHandle = opaqueParamsRes.value;
      const syncShader = shaders.syncOpaqueExposure;

      const syncPass = builder.addComputePass('tsr-opaque-exposure-sync', {
        bufferReads: [eyeBufHandle],
        bufferWrites: [opaqueParamsHandle],
        when(frame) {
          const { useEyeAdapt } = resolveTsrExposure(
            frame.camera,
            exposureHint,
            resolveEyeAdaptRaw(),
          );
          return useEyeAdapt;
        },
        prepare(frame, res) {
          const vs = getViewState(activeViewKey);
          const bufs = ensureViewGpuBuffers(vs);
          const { useEyeAdapt, fallbackExp } = resolveTsrExposure(
            frame.camera,
            exposureHint,
            resolveEyeAdaptRaw(),
          );
          syncOpaqueF32[0] = useEyeAdapt ? 1 : 0;
          syncOpaqueF32[1] = fallbackExp;
          syncOpaqueF32[2] = 0;
          syncOpaqueF32[3] = 0;
          const cfgSlice = res.writeUniform(syncOpaqueBytes);
          const b = res.beginBindingSet();
          b.bindBuffer(0, resolveEyeAdaptBuf());
          b.bindBuffer(1, bufs.opaqueParamsBuf);
          b.bindUniformSlice(2, cfgSlice.offset, cfgSlice.length);
          syncOpaqueBg = b.finish();
        },
        encode(pass) {
          if (syncOpaqueBg !== 0) pass.dispatch(syncShader, syncOpaqueBg, 0, 0, 1, 1, 1);
        },
      });
      if (!syncPass.ok) return syncPass;

      return builder.addComputePass('tsr-measure-opaque', {
        textureReads: [srcColor],
        textureWrites: [opaqueGuide],
        bufferReads: [opaqueParamsHandle],
        prepare(frame, res) {
          const outW = Math.max(1, frame.width | 0);
          const outH = Math.max(1, frame.height | 0);
          const effScale = Math.max(0.5, Math.min(1.0, frame.renderScale ?? renderScale));
          opaqueInW = Math.max(1, Math.round(outW * effScale));
          opaqueInH = Math.max(1, Math.round(outH * effScale));
          const vs = getViewState(activeViewKey);
          const bufs = ensureViewGpuBuffers(vs);
          const { fallbackExp } = resolveTsrExposure(
            frame.camera,
            exposureHint,
            resolveEyeAdaptRaw(),
          );
          opaqueF32[0] = fallbackExp;
          opaqueF32[1] = 0;
          opaqueF32[2] = 0;
          opaqueF32[3] = 0;
          assets.writeBuffer(bufs.opaqueParamsBuf, 0, opaqueBytes);
          const b = res.beginBindingSet();
          res.bindTexture(b, 0, srcColor);
          res.bindTexture(b, 1, opaqueGuide);
          b.bindBuffer(2, bufs.opaqueParamsBuf);
          opaqueBg = b.finish();
        },
        encode(pass) {
          pass.dispatch(
            shaders.opaque,
            opaqueBg,
            0,
            0,
            Math.ceil(opaqueInW / 8),
            Math.ceil(opaqueInH / 8),
            1,
          );
        },
      });
    }

    const prepareRasterOrSimple = (
      frame: KernelStandardPipelineFrame,
      res: Parameters<NonNullable<Parameters<typeof builder.addRasterPass>[1]['prepare']>>[1],
    ) => {
      const outW = Math.max(1, frame.width | 0);
      const outH = Math.max(1, frame.height | 0);
      const effScale = Math.max(0.5, Math.min(1.0, frame.renderScale ?? renderScale));
      opaqueInW = Math.max(1, Math.round(outW * effScale));
      opaqueInH = Math.max(1, Math.round(outH * effScale));
      const { fallbackExp } = resolveTsrExposure(frame.camera, exposureHint, undefined);
      opaqueF32[0] = fallbackExp;
      opaqueF32[1] = 0;
      opaqueF32[2] = 0;
      opaqueF32[3] = 0;
      const opaqueSlice = res.writeUniform(opaqueBytes);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, srcColor);
      if (useCompute) {
        res.bindTexture(b, 1, opaqueGuide);
        b.bindUniformSlice(2, opaqueSlice.offset, opaqueSlice.length);
      } else {
        b.bindUniformSlice(1, opaqueSlice.offset, opaqueSlice.length);
      }
      opaqueBg = b.finish();
    };

    return useCompute
      ? builder.addComputePass('tsr-measure-opaque', {
          textureReads: [srcColor],
          textureWrites: [opaqueGuide],
          prepare: prepareRasterOrSimple,
          encode(pass) {
            pass.dispatch(
              shaders.opaque,
              opaqueBg,
              0,
              0,
              Math.ceil(opaqueInW / 8),
              Math.ceil(opaqueInH / 8),
              1,
            );
          },
        })
      : builder.addRasterPass('tsr-measure-opaque', {
          reads: [srcColor],
          colorAttachments: [
            { target: opaqueGuide, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
          ],
          prepare: prepareRasterOrSimple,
          encode(pass) {
            pass.setViewport(0, 0, opaqueInW, opaqueInH, 0, 1);
            pass.setScissor(0, 0, opaqueInW, opaqueInH);
            pass.drawFullscreen(shaders.opaque, opaqueBg);
          },
        });
  };

  // Pre-transparent feature: captures `tsr-opaque-guide` before fog and translucency mutate scene color
  // so `tsr-moire-clamp` measures true `InputLumaModification` (UE 5.8.1 TSRMeasureFlickeringLuma).
  const opaqueFeature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: `${name}.opaque`,
    stage: 'before-transparent',
    enabled: options.enabled ?? true,
    install(builder, targets) {
      if (targets.sceneDepth === undefined) return ok(undefined);
      const srcColor = targets.currentColor ?? targets.sceneColor;
      const scale = targets.sceneScale;
      const opaqueGuideRes = builder.createTexture('tsr-opaque-guide', {
        format: 'rgba8unorm',
        ...(scale !== undefined && scale !== 1 ? { scale } : {}),
      });
      if (!opaqueGuideRes.ok) return opaqueGuideRes;
      const opaqueGuide = opaqueGuideRes.value;
      targets.setExtra?.(TSR_OPAQUE_GUIDE_EXTRA_KEY, opaqueGuide);
      return installOpaqueMeasurePasses(builder, srcColor, opaqueGuide, `${name}.opaque`);
    },
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name,
    stage,
    after: ['kernel.gtao'],
    before: [
      'kernel.auto-exposure.half',
      'kernel.auto-exposure',
      'kernel.outline',
      'kernel.camera-post-effects',
    ],
    enabled: options.enabled ?? true,
    install(builder, targets) {
      if (targets.sceneDepth === undefined) return ok(undefined);
      const srcColor = targets.currentColor ?? targets.sceneColor;
      const depthSource = targets.extras?.gbufDepth ?? targets.sceneDepth;
      const depthView = builder.view(depthSource, { aspect: 'depth-only' });
      const sceneVelHandle = targets.extras?.[SCENE_VELOCITY_EXTRA_KEY];
      const coverageHandle = targets.extras?.[SCENE_COVERAGE_EXTRA_KEY];
      const secondaryHandle = targets.extras?.[SCENE_SECONDARY_REACTIVITY_EXTRA_KEY];
      const hasCoverage = coverageHandle !== undefined;
      const hasSecondary = secondaryHandle !== undefined;
      const leanTemporal = useCompute && !hasCoverage && !hasSecondary;
      const hasTranslucentResponse = targets.hasTransparent === true;
      let translucentResponseProgram: ShaderProgramId | undefined;
      if (hasTranslucentResponse) {
        const trRes = ensureTranslucentResponseShader();
        if (!trRes.ok) return trRes;
        translucentResponseProgram = trRes.value;
      }

      let colorSlot: TemporalHistorySlot | undefined;
      let stabSlot: TemporalHistorySlot | undefined;
      let dilatedSlot: TemporalHistorySlot | undefined;
      let guideSlot: TemporalHistorySlot | undefined;
      let moireSlot: TemporalHistorySlot | undefined;
      let responseSlot: TemporalHistorySlot | undefined;

      // Per-frame cached values prepared once before `tsr-exposure-sync` / `tsr-dilate`
      let frameViewState: TsrViewState = getViewState(activeViewKey);
      let frameInW = 1;
      let frameInH = 1;
      let frameOutW = 1;
      let frameOutH = 1;
      let frameParamsSlice: { readonly offset: number; readonly length: number } = {
        offset: 0,
        length: TSR_PARAMS_BYTES,
      };
      let frameViewSlice: { readonly offset: number; readonly length: number } = {
        offset: 0,
        length: SCENE_VELOCITY_VIEW_BYTES,
      };
      let frameResSource: 0 | 1 | undefined;
      let frameResStoreDue = false;
      let frameResStoreSlot: 0 | 1 = 0;
      let frameReset = true;
      let frameCurrExposure = 1;
      let frameUseEyeAdapt = false;
      let frameCurrUnjitteredVp: Float32Array | undefined;
      let framePreparedFor: KernelStandardPipelineFrame | undefined;
      let frameParamsPreparedFor: KernelStandardPipelineFrame | undefined;

      const ensureSlots = (frame: KernelStandardPipelineFrame): void => {
        if (framePreparedFor === frame) return;
        const vs = getViewState(activeViewKey);
        frameViewState = vs;
        const outW = Math.max(1, frame.width | 0);
        const outH = Math.max(1, frame.height | 0);
        const effScale = Math.max(0.5, Math.min(1.0, frame.renderScale ?? renderScale));
        const inExt = resolveRenderScaledExtent(outW, outH, effScale);
        const inW = inExt.width;
        const inH = inExt.height;
        frameInW = inW;
        frameInH = inH;
        frameOutW = outW;
        frameOutH = outH;

        const cRes = historyPool.acquire(vs.colorKey, {
          width: outW,
          height: outH,
          format: hdrFormat === 'rgba16float' ? TEXTURE_FORMAT_RGBA16_FLOAT : hdrFormat,
          usage: historyUsage,
          labelPrefix: `tsr-history-color-${vs.labelSuffix}`,
          seedZeros: true,
        });
        const sRes = historyPool.acquire(vs.stabKey, {
          width: outW,
          height: outH,
          format: TEXTURE_FORMAT_RGBA8_UNORM,
          usage: historyUsage,
          labelPrefix: `tsr-history-stability-${vs.labelSuffix}`,
          seedZeros: true,
        });
        const dRes = historyPool.acquire(vs.dilatedKey, {
          width: outW,
          height: outH,
          format: TEXTURE_FORMAT_RGBA16_FLOAT,
          usage: historyUsage,
          labelPrefix: `tsr-history-dilated-${vs.labelSuffix}`,
          seedZeros: true,
        });
        const gRes = historyPool.acquire(vs.guideKey, {
          width: outW,
          height: outH,
          format: TEXTURE_FORMAT_RGBA16_FLOAT,
          usage: historyUsage,
          labelPrefix: `tsr-guide-${vs.labelSuffix}`,
          seedZeros: true,
        });
        const mRes = historyPool.acquire(vs.moireKey, {
          width: outW,
          height: outH,
          format: TEXTURE_FORMAT_RGBA16_FLOAT,
          usage: historyUsage,
          labelPrefix: `tsr-moire-${vs.labelSuffix}`,
          seedZeros: true,
        });
        const rRes = hasTranslucentResponse
          ? historyPool.acquire(vs.responseKey, {
              width: outW,
              height: outH,
              format: TEXTURE_FORMAT_RGBA8_UNORM,
              usage: historyUsage,
              labelPrefix: `tsr-response-${vs.labelSuffix}`,
              seedZeros: true,
            })
          : undefined;
        colorSlot = cRes.ok ? cRes.value : undefined;
        stabSlot = sRes.ok ? sRes.value : undefined;
        dilatedSlot = dRes.ok ? dRes.value : undefined;
        guideSlot = gRes.ok ? gRes.value : undefined;
        moireSlot = mRes.ok ? mRes.value : undefined;
        responseSlot = rRes?.ok ? rRes.value : undefined;

        if (resurrection) {
          ensureResurrectionSlot(vs, 0, outW, outH, inW, inH);
          ensureResurrectionSlot(vs, 1, outW, outH, inW, inH);
        }

        const historyValid = colorSlot?.historyValid === true && vs.hasPrevVp;
        frameReset = !historyValid;
        frameResSource = resurrection
          ? pickSourceSlot(vs.resurrectionFrame, vs.resurrectionSlots, inW, inH, frameReset)
          : undefined;
        frameResStoreDue =
          resurrection &&
          isStoreDue(vs.resurrectionFrame, vs.resurrectionSlots, frameReset, resurrectionInterval);
        frameResStoreSlot = pickStoreSlot(vs.resurrectionFrame, vs.resurrectionSlots);
        framePreparedFor = frame;
      };

      const importTex = (
        label: string,
        format: GPUTextureFormat,
        resolve: (f: KernelStandardPipelineFrame) => TextureId,
      ) =>
        builder.importTexture(label, { format }, (f) => {
          ensureSlots(f);
          return resolve(f);
        });

      const histColorReadRes = importTex(
        `${name}.hist-color-read`,
        hdrFormat,
        () => colorSlot?.read ?? (0 as never),
      );
      if (!histColorReadRes.ok) return histColorReadRes;
      const histColorWriteRes = importTex(
        `${name}.hist-color-write`,
        hdrFormat,
        () => colorSlot?.write ?? (0 as never),
      );
      if (!histColorWriteRes.ok) return histColorWriteRes;
      const histStabReadRes = importTex(
        `${name}.hist-stab-read`,
        'rgba8unorm',
        () => stabSlot?.read ?? (0 as never),
      );
      if (!histStabReadRes.ok) return histStabReadRes;
      const histStabWriteRes = importTex(
        `${name}.hist-stab-write`,
        'rgba8unorm',
        () => stabSlot?.write ?? (0 as never),
      );
      if (!histStabWriteRes.ok) return histStabWriteRes;
      const dilatedReadRes = importTex(
        `${name}.dilated-read`,
        'rgba16float',
        () => dilatedSlot?.read ?? (0 as never),
      );
      if (!dilatedReadRes.ok) return dilatedReadRes;
      const dilatedWriteRes = importTex(
        `${name}.dilated-write`,
        'rgba16float',
        () => dilatedSlot?.write ?? (0 as never),
      );
      if (!dilatedWriteRes.ok) return dilatedWriteRes;
      const guideReadRes = importTex(
        `${name}.guide-read`,
        'rgba16float',
        () => guideSlot?.read ?? (0 as never),
      );
      if (!guideReadRes.ok) return guideReadRes;
      const guideWriteRes = importTex(
        `${name}.guide-write`,
        'rgba16float',
        () => guideSlot?.write ?? (0 as never),
      );
      if (!guideWriteRes.ok) return guideWriteRes;
      const moireReadRes = importTex(
        `${name}.moire-read`,
        'rgba16float',
        () => moireSlot?.read ?? (0 as never),
      );
      if (!moireReadRes.ok) return moireReadRes;
      const moireWriteRes = importTex(
        `${name}.moire-write`,
        'rgba16float',
        () => moireSlot?.write ?? (0 as never),
      );
      if (!moireWriteRes.ok) return moireWriteRes;
      let responseRead: KernelGraphTextureHandle | undefined;
      let responseWrite: KernelGraphTextureHandle | undefined;
      if (hasTranslucentResponse) {
        const responseReadRes = importTex(
          `${name}.response-read`,
          'rgba8unorm',
          () => responseSlot?.read ?? (0 as never),
        );
        if (!responseReadRes.ok) return responseReadRes;
        const responseWriteRes = importTex(
          `${name}.response-write`,
          'rgba8unorm',
          () => responseSlot?.write ?? (0 as never),
        );
        if (!responseWriteRes.ok) return responseWriteRes;
        responseRead = responseReadRes.value;
        responseWrite = responseWriteRes.value;
      }

      const resSourceIdx = () => frameResSource ?? frameResStoreSlot;
      const resGuideSrcRes = importTex(
        `${name}.res-source-guide`,
        'rgba16float',
        () =>
          frameViewState.resurrectionSlots[resSourceIdx()].guideTex ??
          guideSlot?.read ??
          (0 as never),
      );
      if (!resGuideSrcRes.ok) return resGuideSrcRes;
      const resColorSrcRes = importTex(
        `${name}.res-source-color`,
        'rgba16float',
        () =>
          frameViewState.resurrectionSlots[resSourceIdx()].colorTex ??
          colorSlot?.read ??
          (0 as never),
      );
      if (!resColorSrcRes.ok) return resColorSrcRes;
      const resStabSrcRes = importTex(`${name}.res-source-stab`, 'rgba8unorm', () =>
        ensureResurrectionValidityTex(),
      );
      if (!resStabSrcRes.ok) return resStabSrcRes;

      const resGuideDstRes = importTex(
        `${name}.res-store-guide`,
        'rgba16float',
        () => frameViewState.resurrectionSlots[frameResStoreSlot].guideTex ?? (0 as never),
      );
      if (!resGuideDstRes.ok) return resGuideDstRes;
      const resColorDstRes = importTex(
        `${name}.res-store-color`,
        'rgba16float',
        () => frameViewState.resurrectionSlots[frameResStoreSlot].colorTex ?? (0 as never),
      );
      if (!resColorDstRes.ok) return resColorDstRes;

      let velInputHandle: KernelGraphTextureHandle;
      if (sceneVelHandle !== undefined) {
        velInputHandle = sceneVelHandle;
      } else {
        const fbRes = importTex(`${name}.fallback-vel`, 'r32uint', () =>
          ensureFallbackVelTex(frameInW, frameInH),
        );
        if (!fbRes.ok) return fbRes;
        velInputHandle = fbRes.value;
      }

      // Transient textures at surface capacity (matching UE / Direct-RHI TSR layout)
      const createTransient = (label: string, format: GPUTextureFormat) =>
        builder.createTexture(label, { format });

      let opaqueGuide: KernelGraphTextureHandle;
      const preOpaqueGuide = targets.extras?.[TSR_OPAQUE_GUIDE_EXTRA_KEY];
      if (preOpaqueGuide !== undefined) {
        opaqueGuide = preOpaqueGuide;
      } else {
        const scale = targets.sceneScale;
        const opaqueGuideRes = builder.createTexture('tsr-opaque-guide', {
          format: 'rgba8unorm',
          ...(scale !== undefined && scale !== 1 ? { scale } : {}),
        });
        if (!opaqueGuideRes.ok) return opaqueGuideRes;
        opaqueGuide = opaqueGuideRes.value;
        const inlineOpaqueRes = installOpaqueMeasurePasses(
          builder,
          srcColor,
          opaqueGuide,
          `${name}.inline-opaque`,
        );
        if (!inlineOpaqueRes.ok) return inlineOpaqueRes;
      }

      const dilateEdgeRes = createTransient('tsr-dilate-edge', 'rgba8unorm');
      if (!dilateEdgeRes.ok) return dilateEdgeRes;
      const decimateRes = createTransient('tsr-decimate', 'rgba8unorm');
      if (!decimateRes.ok) return decimateRes;
      const inputGcsRes = createTransient('tsr-input-gcs', 'rgba16float');
      if (!inputGcsRes.ok) return inputGcsRes;
      const historyGcsRes = createTransient('tsr-reprojected-gcs', 'rgba16float');
      if (!historyGcsRes.ok) return historyGcsRes;
      const resurrectedRes = createTransient('tsr-resurrected', 'rgba16float');
      if (!resurrectedRes.ok) return resurrectedRes;
      const reprojectedMoireRes = createTransient('tsr-reprojected-moire', 'rgba16float');
      if (!reprojectedMoireRes.ok) return reprojectedMoireRes;
      const moireFieldRes = createTransient('tsr-flicker-field', 'rgba16float');
      if (!moireFieldRes.ok) return moireFieldRes;
      const moireRawRes = createTransient('tsr-flicker-raw', 'rgba16float');
      if (!moireRawRes.ok) return moireRawRes;
      const moireUpdateRes = createTransient('tsr-flicker-update', 'rgba16float');
      if (!moireUpdateRes.ok) return moireUpdateRes;
      const moireErrorRes = createTransient('tsr-flicker-error', 'rgba16float');
      if (!moireErrorRes.ok) return moireErrorRes;
      const clampedInputRes = createTransient('tsr-clamped-input', 'rgba16float');
      if (!clampedInputRes.ok) return clampedInputRes;
      const clampedHistoryRes = createTransient('tsr-clamped-history', 'rgba16float');
      if (!clampedHistoryRes.ok) return clampedHistoryRes;
      const clampEnergyRes = createTransient('tsr-clamp-energy', 'rgba16float');
      if (!clampEnergyRes.ok) return clampEnergyRes;
      const clampDeltaRes = createTransient('tsr-clamp-delta', 'rgba16float');
      if (!clampDeltaRes.ok) return clampDeltaRes;
      const resClampedInputRes = createTransient('tsr-resurrected-clamped-input', 'rgba16float');
      if (!resClampedInputRes.ok) return resClampedInputRes;
      const resClampedHistoryRes = createTransient(
        'tsr-resurrected-clamped-history',
        'rgba16float',
      );
      if (!resClampedHistoryRes.ok) return resClampedHistoryRes;
      const resClampEnergyRes = createTransient('tsr-resurrected-clamp-energy', 'rgba16float');
      if (!resClampEnergyRes.ok) return resClampEnergyRes;
      const resClampDeltaRes = createTransient('tsr-resurrected-clamp-delta', 'rgba16float');
      if (!resClampDeltaRes.ok) return resClampDeltaRes;
      let decisionRaw: KernelGraphTextureHandle | undefined;
      let guideRaw: KernelGraphTextureHandle | undefined;
      if (hasTranslucentResponse) {
        const decisionRawRes = createTransient('tsr-rejection-raw', 'rgba8unorm');
        if (!decisionRawRes.ok) return decisionRawRes;
        const guideRawRes = createTransient('tsr-guide-raw', 'rgba16float');
        if (!guideRawRes.ok) return guideRawRes;
        decisionRaw = decisionRawRes.value;
        guideRaw = guideRawRes.value;
      }
      const decisionRes = createTransient('tsr-rejection', 'rgba8unorm');
      if (!decisionRes.ok) return decisionRes;
      const spatialRes = createTransient('tsr-spatial', 'rgba8unorm');
      if (!spatialRes.ok) return spatialRes;

      let halfColorTex: KernelGraphTextureHandle | undefined;
      if (emitHalfOutput && useCompute) {
        const halfRes = builder.createTexture('tsr-half-color', {
          format: hdrFormat,
          scale: 0.5,
        });
        if (!halfRes.ok) return halfRes;
        halfColorTex = halfRes.value;
        targets.setExtra?.('post-scene-color-half', halfColorTex);
      }

      const histColorRead = histColorReadRes.value;
      const histColorWrite = histColorWriteRes.value;
      const histStabRead = histStabReadRes.value;
      const histStabWrite = histStabWriteRes.value;
      const dilatedRead = dilatedReadRes.value;
      const dilatedWrite = dilatedWriteRes.value;
      const guideRead = guideReadRes.value;
      const guideWrite = guideWriteRes.value;
      const moireRead = moireReadRes.value;
      const moireWrite = moireWriteRes.value;
      const resGuideSrc = resGuideSrcRes.value;
      const resColorSrc = resColorSrcRes.value;
      const resStabSrc = resStabSrcRes.value;
      const resGuideDst = resGuideDstRes.value;
      const resColorDst = resColorDstRes.value;

      let dilatedCurrent: KernelGraphTextureHandle = dilatedWrite;
      if (!leanTemporal) {
        const dcRes = createTransient('tsr-dilated-current', 'rgba16float');
        if (!dcRes.ok) return dcRes;
        dilatedCurrent = dcRes.value;
      }

      const dilateEdge = dilateEdgeRes.value;
      const decimate = decimateRes.value;
      const inputGcs = inputGcsRes.value;
      const historyGcs = historyGcsRes.value;
      const resurrected = resurrectedRes.value;
      const reprojectedMoire = reprojectedMoireRes.value;
      const moireField = moireFieldRes.value;
      const moireRaw = moireRawRes.value;
      const moireUpdate = moireUpdateRes.value;
      const moireError = moireErrorRes.value;
      const clampedInput = clampedInputRes.value;
      const clampedHistory = clampedHistoryRes.value;
      const clampEnergy = clampEnergyRes.value;
      const clampDelta = clampDeltaRes.value;
      const resClampedInput = resClampedInputRes.value;
      const resClampedHistory = resClampedHistoryRes.value;
      const resClampEnergy = resClampEnergyRes.value;
      const resClampDelta = resClampDeltaRes.value;
      const decision = decisionRes.value;
      const spatial = spatialRes.value;

      let tsrParamsBufHandle: KernelGraphBufferHandle | undefined;
      let eyeAdaptBufHandle: KernelGraphBufferHandle | undefined;
      let exposureHistBufHandle: KernelGraphBufferHandle | undefined;
      if (useCompute) {
        const pRes = builder.importBuffer(
          `${name}.params-buf`,
          () => ensureViewGpuBuffers(frameViewState).tsrParamsBuf,
        );
        if (!pRes.ok) return pRes;
        tsrParamsBufHandle = pRes.value;
        const eRes = builder.importBuffer(`${name}.eye-adapt-buf`, () => resolveEyeAdaptBuf());
        if (!eRes.ok) return eRes;
        eyeAdaptBufHandle = eRes.value;
        const hRes = builder.importBuffer(
          `${name}.exposure-history-buf`,
          () => ensureViewGpuBuffers(frameViewState).exposureHistoryBuf,
        );
        if (!hRes.ok) return hRes;
        exposureHistBufHandle = hRes.value;
      }

      const prepareSharedParams = (
        frame: KernelStandardPipelineFrame,
        res: Parameters<NonNullable<Parameters<typeof builder.addComputePass>[1]['prepare']>>[1],
      ): void => {
        ensureSlots(frame);
        if (frameParamsPreparedFor === frame) return;
        frameParamsPreparedFor = frame;
        const vs = frameViewState;
        const cam = frame.camera;
        const unjitVp = cam.unjitteredViewProj ?? cam.viewProj;
        frameCurrUnjitteredVp = new Float32Array(unjitVp);
        const jxUv = cam.jitterNdc !== undefined ? cam.jitterNdc[0] * 0.5 : 0;
        const jyUv = cam.jitterNdc !== undefined ? -cam.jitterNdc[1] * 0.5 : 0;
        const historyValid = !frameReset;
        const analysisValid =
          historyValid && vs.prevInputW === frameInW && vs.prevInputH === frameInH;
        const deltaSeconds = Math.max(0.001, Math.min(0.25, frame.deltaSeconds ?? 1 / 60));
        const { useEyeAdapt, fallbackExp } = resolveTsrExposure(
          cam,
          exposureHint,
          useCompute ? resolveEyeAdaptRaw() : undefined,
        );
        frameUseEyeAdapt = useEyeAdapt;
        frameCurrExposure = fallbackExp;

        paramsBytes.fill(0);
        paramsF32[0] = jxUv;
        paramsF32[1] = jyUv;
        paramsF32[2] = historyValid ? vs.prevJitterUv[0] : 0;
        paramsF32[3] = historyValid ? vs.prevJitterUv[1] : 0;
        paramsF32[4] = frameInW;
        paramsF32[5] = frameInH;
        paramsF32[6] = vs.prevInputW > 0 ? vs.prevInputW : frameInW;
        paramsF32[7] = vs.prevInputH > 0 ? vs.prevInputH : frameInH;
        paramsU32[8] = historyValid ? 1 : 0;
        paramsU32[9] = analysisValid ? 1 : 0;
        paramsU32[10] = vs.tsrFrameIndex >>> 0;
        paramsU32[11] = hasSecondary ? 1 : 0;
        paramsU32[12] = hasCoverage ? 1 : 0;
        paramsF32[13] = deltaSeconds;
        paramsF32[14] = frameOutW;
        paramsF32[15] = frameOutH;

        const proj = cam.proj;
        const proj0 = proj?.[0] ?? 0;
        const isOrtho =
          cam.projection === 'orthographic' || (proj !== undefined && (proj[15] ?? 0) > 0.5);
        const halfExtent = proj !== undefined && Math.abs(proj0) > 1e-6 ? 1 / proj0 : 1;
        const near = cam.near ?? 0.1;
        const far = cam.far ?? 100;
        paramsF32[16] = isOrtho ? 0 : halfExtent / frameInW;
        paramsF32[17] = isOrtho ? halfExtent / frameInW : 0;
        paramsF32[18] = isOrtho ? far : 0;
        paramsF32[19] = 0;

        const flicker = computeFlickerTerms(deltaSeconds, frameInW);
        paramsF32[20] = flicker.invThreshold;
        paramsF32[21] = flicker.invMaxParallax;
        paramsF32[22] = fallbackExp;
        paramsF32[23] = historyValid ? vs.prevGuideExposure : fallbackExp;

        const prevVpRef = historyValid ? vs.prevUnjitteredVp : unjitVp;
        paramsF32.set(clipToClip(matScratchA, matScratchB, matScratchC, unjitVp, prevVpRef), 24);
        const dx = historyValid ? vs.prevCamPos[0] - cam.position[0] : 0;
        const dy = historyValid ? vs.prevCamPos[1] - cam.position[1] : 0;
        const dz = historyValid ? vs.prevCamPos[2] - cam.position[2] : 0;
        paramsF32.set(
          clipToClip(matScratchA, matScratchB, matScratchC, unjitVp, prevVpRef, [dx, dy, dz]),
          40,
        );

        if (proj !== undefined && proj.length >= 16) {
          paramsF32[56] = proj[10] ?? 0;
          paramsF32[57] = proj[14] ?? 0;
          paramsF32[58] = proj[11] ?? 0;
          paramsF32[59] = proj[15] ?? 1;
        } else {
          const denom = Math.max(far - near, 1e-5);
          if (isOrtho) {
            paramsF32[56] = 1 / denom;
            paramsF32[57] = far / denom;
            paramsF32[58] = 0;
            paramsF32[59] = 1;
          } else {
            paramsF32[56] = near / denom;
            paramsF32[57] = (far * near) / denom;
            paramsF32[58] = -1;
            paramsF32[59] = 0;
          }
        }

        if (frameResSource !== undefined) {
          const slot = vs.resurrectionSlots[frameResSource];
          paramsF32.set(
            clipToClip(matScratchA, matScratchB, matScratchC, unjitVp, slot.viewProjection),
            60,
          );
          paramsU32[76] = 1;
          f32BitsF[0] = slot.exposure;
          paramsU32[77] = f32BitsU[0] ?? 0;
        } else {
          paramsF32.set(mat4Identity(matScratchA), 60);
          paramsU32[76] = 0;
          paramsU32[77] = 0;
        }
        paramsU32[78] = leanTemporal ? 1 : 0;
        paramsU32[79] = 0;

        if (useCompute) {
          const bufs = ensureViewGpuBuffers(vs);
          assets.writeBuffer(bufs.tsrParamsBuf, 0, paramsBytes);
          if (useEyeAdapt && !vs.hadGpuExposure) {
            seedHistoryF32[0] = vs.prevGuideExposure;
            seedHistoryF32[1] = vs.prevGuideExposure;
            seedHistoryF32[2] = vs.resurrectionSlots[0].exposure;
            seedHistoryF32[3] = vs.resurrectionSlots[1].exposure;
            assets.writeBuffer(bufs.exposureHistoryBuf, 0, seedHistoryBytes);
            vs.hadGpuExposure = true;
          }
        } else {
          frameParamsSlice = res.writeUniform(paramsBytes);
        }

        const velSource = sceneVelocityProvider?.();
        if (velSource !== undefined) {
          frameViewSlice = res.writeUniform(velSource.getVelocityViewBytes());
        } else {
          fallbackViewF32.fill(0);
          fallbackViewF32.set(cam.viewProj, 0);
          kernelMat4Invert(cam.viewProj, matScratchA);
          fallbackViewF32.set(matScratchA, 44);
          fallbackViewF32.set(unjitVp, 196);
          fallbackViewF32.set(prevVpRef, 212);
          fallbackViewF32[228] = near;
          fallbackViewF32[229] = far;
          fallbackViewF32[230] = isOrtho ? 1 : 0;
          fallbackViewF32[231] = historyValid ? 1 : 0;
          frameViewSlice = res.writeUniform(fallbackViewBytes);
        }
      };

      if (
        useCompute &&
        shaders.syncTsrExposure !== undefined &&
        tsrParamsBufHandle !== undefined &&
        eyeAdaptBufHandle !== undefined &&
        exposureHistBufHandle !== undefined
      ) {
        const syncShader = shaders.syncTsrExposure;
        let syncTsrBg: BindingSetId = 0 as BindingSetId;
        const syncTsrPass = builder.addComputePass('tsr-exposure-sync', {
          bufferReads: [eyeAdaptBufHandle],
          bufferWrites: [tsrParamsBufHandle, exposureHistBufHandle],
          when(frame) {
            ensureSlots(frame);
            const { useEyeAdapt } = resolveTsrExposure(
              frame.camera,
              exposureHint,
              resolveEyeAdaptRaw(),
            );
            return useEyeAdapt || frameViewState.hadGpuExposure;
          },
          prepare(frame, res) {
            prepareSharedParams(frame, res);
            const vs = frameViewState;
            const bufs = ensureViewGpuBuffers(vs);
            const writeIdx = vs.exposureParity;
            const readIdx = writeIdx === 0 ? 1 : 0;
            const flags =
              (frameUseEyeAdapt ? 1 : 0) |
              (!frameReset ? 2 : 0) |
              (frameResSource !== undefined ? 4 : 0) |
              (frameResStoreDue ? 8 : 0) |
              (readIdx << 4) |
              (writeIdx << 5) |
              ((frameResSource ?? 0) << 6) |
              (frameResStoreSlot << 7);
            syncTsrU32[0] = flags >>> 0;
            f32BitsF[0] = frameCurrExposure;
            syncTsrU32[1] = f32BitsU[0] ?? 0;
            syncTsrU32[2] = 0;
            syncTsrU32[3] = 0;
            const cfgSlice = res.writeUniform(syncTsrBytes);
            const b = res.beginBindingSet();
            b.bindBuffer(0, resolveEyeAdaptBuf());
            b.bindBuffer(1, bufs.tsrParamsBuf);
            b.bindBuffer(2, bufs.exposureHistoryBuf);
            b.bindUniformSlice(3, cfgSlice.offset, cfgSlice.length);
            syncTsrBg = b.finish();
          },
          encode(pass) {
            if (syncTsrBg !== 0) pass.dispatch(syncShader, syncTsrBg, 0, 0, 1, 1, 1);
          },
        });
        if (!syncTsrPass.ok) return syncTsrPass;
      }

      // Helper for adding the 14 uniform-layout UE 5.8.1 compute or raster stages
      const addStage = (spec: {
        readonly passName: string;
        readonly shader: ShaderProgramId;
        readonly reads: readonly KernelGraphTextureRef[];
        readonly writes: readonly KernelGraphTextureHandle[];
        readonly wgX: number;
        readonly wgY: number;
        readonly outputDomain?: boolean;
        readonly bindVelocity?: boolean;
        readonly when?: () => boolean;
        readonly onPrepare?: (frame: KernelStandardPipelineFrame) => void;
        readonly onEncoded?: (frame: KernelStandardPipelineFrame) => void;
      }) => {
        let bg: BindingSetId = 0 as BindingSetId;
        const textureReads: KernelGraphTextureRef[] = spec.bindVelocity
          ? [...spec.reads, depthView]
          : [...spec.reads];
        if (!useCompute) {
          return builder.addRasterPass(spec.passName, {
            reads: textureReads,
            colorAttachments: spec.writes.map((target) => ({
              target,
              loadOp: 'clear' as const,
              storeOp: 'store' as const,
              clearColor: [0, 0, 0, 0] as const,
            })),
            ...(spec.when === undefined ? {} : { when: spec.when }),
            prepare(frame, res) {
              prepareSharedParams(frame, res);
              const b = res.beginBindingSet();
              const count = spec.reads.length;
              for (let i = 0; i < count; i++) {
                const readRef = spec.reads[i];
                if (readRef !== undefined) res.bindTexture(b, i, readRef);
              }
              b.bindSampler(count, linearSampler);
              b.bindUniformSlice(count + 1, frameParamsSlice.offset, frameParamsSlice.length);
              if (spec.bindVelocity) {
                res.bindTexture(b, 17, depthView);
                b.bindUniformSlice(18, frameViewSlice.offset, frameViewSlice.length);
              }
              bg = b.finish();
              spec.onPrepare?.(frame);
            },
            encode(pass, frame) {
              const w = spec.outputDomain ? frameOutW : frameInW;
              const h = spec.outputDomain ? frameOutH : frameInH;
              pass.setViewport(0, 0, w, h, 0, 1);
              pass.setScissor(0, 0, w, h);
              pass.drawFullscreen(spec.shader, bg);
              spec.onEncoded?.(frame);
            },
          });
        }
        return builder.addComputePass(spec.passName, {
          textureReads,
          textureWrites: [...spec.writes],
          ...(tsrParamsBufHandle !== undefined ? { bufferReads: [tsrParamsBufHandle] } : {}),
          ...(spec.when === undefined ? {} : { when: spec.when }),
          prepare(frame, res) {
            prepareSharedParams(frame, res);
            const bufs = ensureViewGpuBuffers(frameViewState);
            const b = res.beginBindingSet();
            const count = spec.reads.length;
            for (let i = 0; i < count; i++) {
              const readRef = spec.reads[i];
              if (readRef !== undefined) res.bindTexture(b, i, readRef);
            }
            b.bindSampler(count, linearSampler);
            b.bindBuffer(count + 1, bufs.tsrParamsBuf);
            for (let i = 0; i < spec.writes.length; i++) {
              const writeRef = spec.writes[i];
              if (writeRef !== undefined) res.bindTexture(b, count + 2 + i, writeRef);
            }
            if (spec.bindVelocity) {
              res.bindTexture(b, 17, depthView);
              b.bindUniformSlice(18, frameViewSlice.offset, frameViewSlice.length);
            }
            bg = b.finish();
            spec.onPrepare?.(frame);
          },
          encode(pass, frame) {
            const w = spec.outputDomain ? frameOutW : frameInW;
            const h = spec.outputDomain ? frameOutH : frameInH;
            pass.dispatch(
              spec.shader,
              bg,
              0,
              0,
              Math.ceil(w / spec.wgX),
              Math.ceil(h / spec.wgY),
              1,
            );
            spec.onEncoded?.(frame);
          },
        });
      };

      const resurrects = () => frameResSource !== undefined;
      const reconstructShader = !useCompute
        ? shaders.reconstruct
        : leanTemporal
          ? halfColorTex !== undefined
            ? shaders.reconstructHalf
            : shaders.reconstruct
          : halfColorTex !== undefined
            ? shaders.reconstructFullHalf
            : shaders.reconstructFull;
      const reconstructWrites: KernelGraphTextureHandle[] = !useCompute
        ? [histColorWrite, dilatedWrite, histStabWrite]
        : leanTemporal
          ? halfColorTex !== undefined
            ? [histColorWrite, histStabWrite, halfColorTex]
            : [histColorWrite, histStabWrite]
          : halfColorTex !== undefined
            ? [histColorWrite, dilatedWrite, histStabWrite, halfColorTex]
            : [histColorWrite, dilatedWrite, histStabWrite];

      const stageResults = [
        // Pass 2: tsr-dilate
        addStage({
          passName: 'tsr-dilate',
          shader: shaders.dilate,
          reads: [velInputHandle],
          writes: [dilatedCurrent, dilateEdge],
          wgX: 8,
          wgY: 8,
          bindVelocity: true,
        }),
        // Pass 3: tsr-analyze
        addStage({
          passName: 'tsr-analyze',
          shader: shaders.analyze,
          reads: [
            srcColor,
            dilatedCurrent,
            guideRead,
            moireRead,
            dilatedRead,
            coverageHandle ?? dilatedRead,
            dilateEdge,
          ],
          writes: [inputGcs, historyGcs, reprojectedMoire, decimate],
          wgX: 8,
          wgY: 8,
        }),
        // Pass 4: tsr-resurrect-guide
        addStage({
          passName: 'tsr-resurrect-guide',
          shader: shaders.resurrectGuide,
          reads: [dilatedCurrent, resGuideSrc],
          writes: [resurrected],
          wgX: 8,
          wgY: 8,
          when: resurrects,
        }),
        // Pass 5: tsr-moire-clamp
        addStage({
          passName: 'tsr-moire-clamp',
          shader: shaders.moireClamp,
          reads: [opaqueGuide, reprojectedMoire, srcColor],
          writes: [moireField],
          wgX: 16,
          wgY: 16,
        }),
        // Pass 6: tsr-moire-measure
        addStage({
          passName: 'tsr-moire-measure',
          shader: shaders.moireMeasure,
          reads: [moireField],
          writes: [moireRaw],
          wgX: 16,
          wgY: 16,
        }),
        // Pass 7: tsr-moire-update
        addStage({
          passName: 'tsr-moire-update',
          shader: shaders.moireUpdate,
          reads: [moireRaw, moireField, reprojectedMoire],
          writes: [moireUpdate],
          wgX: 16,
          wgY: 16,
        }),
        // Pass 8: tsr-moire-history
        addStage({
          passName: 'tsr-moire-history',
          shader: shaders.moireHistory,
          reads: [moireUpdate, moireField, reprojectedMoire, historyGcs, dilateEdge],
          writes: [moireWrite, moireError],
          wgX: 16,
          wgY: 16,
        }),
        // Pass 9: tsr-clamp
        addStage({
          passName: 'tsr-clamp',
          shader: shaders.clamp,
          reads: [inputGcs, historyGcs],
          writes: [clampedInput, clampedHistory],
          wgX: 16,
          wgY: 16,
        }),
        // Pass 10: tsr-measure
        addStage({
          passName: 'tsr-measure',
          shader: shaders.measure,
          reads: [inputGcs, clampedInput, clampedHistory, moireError],
          writes: [clampEnergy, clampDelta],
          wgX: 16,
          wgY: 16,
        }),
        // Pass 11: tsr-resurrect-clamp
        addStage({
          passName: 'tsr-resurrect-clamp',
          shader: shaders.resurrectClamp,
          reads: [inputGcs, resurrected, clampDelta],
          writes: [resClampedInput, resClampedHistory],
          wgX: 16,
          wgY: 16,
          when: resurrects,
        }),
        // Pass 12: tsr-resurrect-measure
        addStage({
          passName: 'tsr-resurrect-measure',
          shader: shaders.resurrectMeasure,
          reads: [inputGcs, resClampedInput, resClampedHistory, clampDelta],
          writes: [resClampEnergy, resClampDelta],
          wgX: 16,
          wgY: 16,
          when: resurrects,
        }),
        // Pass 13: tsr-reject
        addStage({
          passName: 'tsr-reject',
          shader: shaders.reject,
          reads: [
            inputGcs,
            historyGcs,
            clampEnergy,
            clampDelta,
            decimate,
            resurrected,
            resClampEnergy,
            resClampDelta,
          ],
          writes:
            guideRaw !== undefined && decisionRaw !== undefined
              ? [guideRaw, decisionRaw]
              : [guideWrite, decision],
          wgX: 16,
          wgY: 16,
        }),
        // Optional post-reject pass for scenes with post-opaque translucency (moving translucent trails)
        ...(translucentResponseProgram !== undefined &&
        responseRead !== undefined &&
        responseWrite !== undefined &&
        decisionRaw !== undefined &&
        guideRaw !== undefined
          ? [
              addStage({
                passName: 'tsr-translucent-response',
                shader: translucentResponseProgram,
                reads: [
                  moireField,
                  dilatedCurrent,
                  responseRead,
                  decisionRaw,
                  guideRaw,
                  inputGcs,
                  historyGcs,
                  resurrected,
                ],
                writes: [guideWrite, decision, responseWrite],
                wgX: 8,
                wgY: 8,
              }),
            ]
          : []),
        // Pass 14: tsr-spatial
        addStage({
          passName: 'tsr-spatial',
          shader: shaders.spatial,
          reads: [srcColor, decision],
          writes: [spatial],
          wgX: 8,
          wgY: 8,
        }),
        // Pass 15: tsr-reconstruct (lean 16x8 or full 8x8 when coverage/secondary is bound)
        addStage({
          passName: 'tsr-reconstruct',
          shader: reconstructShader,
          reads: [
            srcColor,
            dilatedCurrent,
            histColorRead,
            dilatedRead,
            histStabRead,
            decision,
            secondaryHandle ?? dilatedRead,
            coverageHandle ?? dilatedRead,
            spatial,
            resColorSrc,
            resStabSrc,
            dilateEdge,
          ],
          writes: reconstructWrites,
          wgX: leanTemporal ? 16 : 8,
          wgY: 8,
          outputDomain: true,
          onPrepare(frame) {
            const vs = frameViewState;
            const unjitVp =
              frameCurrUnjitteredVp ?? frame.camera.unjitteredViewProj ?? frame.camera.viewProj;
            vs.pendingResurrection = frameResStoreDue
              ? {
                  slot: frameResStoreSlot,
                  viewProjection: Float32Array.from(unjitVp),
                  inputWidth: frameInW,
                  inputHeight: frameInH,
                  exposure: frameCurrExposure,
                  reset: frameReset,
                }
              : undefined;
          },
          onEncoded(frame) {
            const vs = frameViewState;
            const cam = frame.camera;
            const unjitVp = frameCurrUnjitteredVp ?? cam.unjitteredViewProj ?? cam.viewProj;
            vs.prevUnjitteredVp.set(unjitVp, 0);
            vs.prevCamPos[0] = cam.position[0];
            vs.prevCamPos[1] = cam.position[1];
            vs.prevCamPos[2] = cam.position[2];
            vs.prevJitterUv[0] = cam.jitterNdc !== undefined ? cam.jitterNdc[0] * 0.5 : 0;
            vs.prevJitterUv[1] = cam.jitterNdc !== undefined ? -cam.jitterNdc[1] * 0.5 : 0;
            vs.prevInputW = frameInW;
            vs.prevInputH = frameInH;
            vs.prevGuideExposure = frameCurrExposure;
            vs.exposureParity = vs.exposureParity === 0 ? 1 : 0;
            vs.hasPrevVp = true;
            vs.tsrFrameIndex += 1;

            // Commit staged resurrection snapshot metadata after successful pass encoding
            // (matching UE5 / resurrection.ts::commitResurrection).
            const pending = vs.pendingResurrection;
            vs.pendingResurrection = undefined;
            const resFrame = vs.resurrectionFrame;
            vs.resurrectionFrame += 1;
            if (pending !== undefined) {
              if (pending.reset) {
                vs.resurrectionSlots[0].storedAt = undefined;
                vs.resurrectionSlots[1].storedAt = undefined;
              }
              const slot = vs.resurrectionSlots[pending.slot];
              slot.viewProjection.set(pending.viewProjection, 0);
              slot.inputWidth = pending.inputWidth;
              slot.inputHeight = pending.inputHeight;
              slot.exposure = pending.exposure;
              slot.storedAt = resFrame;
              slot.fromReset = pending.reset;
              resurrectionCaptures += 1;
            }
            if (ownsPool) historyPool.advanceFrame();
          },
        }),
      ];

      for (const r of stageResults) {
        if (!r.ok) return r;
      }

      // Persistent resurrection snapshot store copies (runs every `resurrectionInterval` frames and on camera cut)
      const copyGuide = builder.addCopyTexturePass('tsr-resurrection-store-guide', {
        source: guideWrite,
        destination: resGuideDst,
        width: () => frameInW,
        height: () => frameInH,
        when: () => frameResStoreDue,
      });
      if (!copyGuide.ok) return copyGuide;
      const copyColor = builder.addCopyTexturePass('tsr-resurrection-store-color', {
        source: histColorWrite,
        destination: resColorDst,
        width: () => frameOutW,
        height: () => frameOutH,
        when: () => frameResStoreDue,
      });
      if (!copyColor.ok) return copyColor;

      targets.setCurrentColor?.(histColorWrite);
      return ok(undefined);
    },
  };

  return ok({
    opaqueFeature,
    feature,
    setRenderScale(scale: number) {
      const clamped = Math.max(0.5, Math.min(1.0, scale));
      if (Math.abs(clamped - renderScale) > 1e-4) {
        renderScale = clamped;
      }
    },
    getRenderScale() {
      return renderScale;
    },
    setExposureHint(exposure: number) {
      exposureHint = Math.max(0.1, exposure);
    },
    setEyeAdaptationSource(source: (() => BufferId | undefined) | undefined) {
      eyeAdaptationSource = source;
    },
    setSceneVelocityProvider(provider: (() => TaaSceneVelocitySource | undefined) | undefined) {
      sceneVelocityProvider = provider;
    },
    setEmitHalfOutput(emit: boolean) {
      if (emitHalfOutput === emit) return false;
      emitHalfOutput = emit;
      return true;
    },
    setActiveViewKey(viewKey: string) {
      activeViewKey = viewKey;
    },
    inspectResurrection(): TsrResurrectionInspection {
      let snapshots = 0;
      let bytes = 0;
      for (const vs of viewStates.values()) {
        for (const slot of vs.resurrectionSlots) {
          if (slot.storedAt !== undefined) snapshots += 1;
          if (slot.width > 0 && slot.height > 0) {
            // color (output-res rgba16float 8B) + guide (render-res rgba16float 8B)
            bytes += slot.width * slot.height * 8 + slot.guideWidth * slot.guideHeight * 8;
          }
        }
      }
      return {
        enabled: resurrection,
        snapshots,
        bytes,
        captures: resurrectionCaptures,
      };
    },
    resetHistory() {
      for (const vs of viewStates.values()) {
        historyPool.invalidate(vs.colorKey);
        historyPool.invalidate(vs.stabKey);
        historyPool.invalidate(vs.dilatedKey);
        historyPool.invalidate(vs.guideKey);
        historyPool.invalidate(vs.moireKey);
        historyPool.invalidate(vs.responseKey);
        vs.resurrectionSlots[0].storedAt = undefined;
        vs.resurrectionSlots[1].storedAt = undefined;
        vs.pendingResurrection = undefined;
        vs.hasPrevVp = false;
        vs.hadGpuExposure = false;
      }
    },
    dispose() {
      for (const id of shaders.all) assets.destroyShaderProgram(id);
      if (translucentResponseShader !== undefined) {
        assets.destroyShaderProgram(translucentResponseShader);
        translucentResponseShader = undefined;
      }
      assets.destroySampler(linearSampler);
      for (const vs of viewStates.values()) {
        destroyResurrectionSlot(vs.resurrectionSlots[0]);
        destroyResurrectionSlot(vs.resurrectionSlots[1]);
        if (vs.opaqueParamsBuf !== undefined) {
          assets.destroyBuffer(vs.opaqueParamsBuf);
          vs.opaqueParamsBuf = undefined;
        }
        if (vs.tsrParamsBuf !== undefined) {
          assets.destroyBuffer(vs.tsrParamsBuf);
          vs.tsrParamsBuf = undefined;
        }
        if (vs.exposureHistoryBuf !== undefined) {
          assets.destroyBuffer(vs.exposureHistoryBuf);
          vs.exposureHistoryBuf = undefined;
        }
        if (!ownsPool) {
          historyPool.release(vs.colorKey);
          historyPool.release(vs.stabKey);
          historyPool.release(vs.dilatedKey);
          historyPool.release(vs.guideKey);
          historyPool.release(vs.moireKey);
          historyPool.release(vs.responseKey);
        }
      }
      viewStates.clear();
      if (dummyEyeAdaptBuf !== undefined) {
        assets.destroyBuffer(dummyEyeAdaptBuf);
        dummyEyeAdaptBuf = undefined;
      }
      if (fallbackVelTex !== undefined) {
        assets.destroyTexture(fallbackVelTex);
        fallbackVelTex = undefined;
      }
      if (resurrectionValidityTex !== undefined) {
        assets.destroyTexture(resurrectionValidityTex);
        resurrectionValidityTex = undefined;
      }
      if (ownsPool) {
        historyPool.dispose();
      }
    },
  });
}
