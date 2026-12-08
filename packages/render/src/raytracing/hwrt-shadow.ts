import type {
  GraphBuffer,
  GraphTextureView,
  RenderGraphBuilder,
  RenderGraphError,
} from '@forgeax/engine-render-graph';
import type {
  BindGroupLayout,
  Buffer,
  ComputePipeline,
  RhiCommandEncoder,
  RhiComputePassEncoder,
  RhiDevice,
  RhiError,
  ShaderModule,
  Texture,
  TextureView,
} from '@forgeax/engine-rhi';
import { ok, type Result } from '@forgeax/engine-types';
import type { _InternalRenderPipelineContext } from '../record/render-context';
import { copyLastDisplayViewShadowBasis } from '../record/view-ubo';
import type { RenderPipelineFrame } from '../render-pipeline';
import { type RayReferenceError, rayReferenceFailure } from './scene';
import type { WorldAcceleration } from './world-acceleration';
import { WORLD_RAY_QUERY_ALPHA_WGSL } from './world-acceleration-alpha';
import { WORLD_ACCELERATION_TABLE_LAYOUT } from './world-acceleration-coverage';

const UNIFORM = 0x40;
const STORAGE = 0x80;
const COPY_DST = 0x8;
const TEX_STORAGE = 0x8;
const TEX_TEXTURE_BINDING = 0x4;
const TEX_COPY_SRC = 0x1;

/**
 * Default solar angular radius in radians (~0.533 deg / 2 = 0.00465 rad).
 * Controls soft penumbra cone angle; 0 produces crisp hard ray-traced shadows.
 */
export const DEFAULT_HWRT_SUN_ANGULAR_RADIUS = 0.00465;

/** Default number of A-Trous edge-preserving bilateral denoise passes (step 1, 2). */
export const DEFAULT_HWRT_SHADOW_DENOISE_PASSES = 2;

/**
 * Portable WGSL compute shaders for real-time Hardware Ray-Traced Direct Shadows:
 * 1. `hwrtTraceDirectionalShadow`: traces soft-area directional sun rays against
 *    `WorldAcceleration` TLAS with P0a MASK alpha-test cutout and P1 skinned BLAS,
 *    using IGN + R2 golden-ratio concentric disk sampling and recording hit distance
 *    for contact-hardening penumbra.
 * 2. `hwrtDenoiseDirectionalShadow`: depth-, normal-, and hit-distance-adaptive
 *    A-Trous edge-preserving bilateral filter; optionally writes final visibility
 *    directly into `diffuseGiBaseline[pixel * 3u]` for zero-extra-binding deferred lighting.
 */
export const HWRT_DIRECTIONAL_SHADOW_WGSL = `enable wgpu_ray_query;

struct HwrtShadowTraceParams {
  invViewProj: mat4x4f,
  lightDirAndTanRadius: vec4f,
  viewportAndFrame: vec4u,
  biasAndRange: vec4f,
}

@group(0) @binding(0) var worldTlas: acceleration_structure;
@group(0) @binding(2) var<storage, read> traversalInstances: array<vec4u>;
fn worldRayQueryOpaque(instance: u32, primitive: u32) -> bool {
  if (instance == 0u || instance >= traversalInstances[0].z / ${WORLD_ACCELERATION_TABLE_LAYOUT.rowWords}u) { return false; }
  let row = traversalInstances[instance];
  if (primitive >= (row.z >> ${WORLD_ACCELERATION_TABLE_LAYOUT.modeBits}u)) { return false; }
  let mode = row.z & ${(1 << WORLD_ACCELERATION_TABLE_LAYOUT.modeBits) - 1}u;
  if (mode < 2u) { return mode == 0u; }
  if (mode != 2u) { return false; }
  let word = row.w + (primitive >> 5u);
  let first = traversalInstances[0].z;
  let count = traversalInstances[0].w;
  if (row.w < first || word < row.w || word - first >= count || word / 4u >= arrayLength(&traversalInstances)) { return false; }
  return ((traversalInstances[word / 4u][word & 3u] >> (primitive & 31u)) & 1u) != 0u;
}
${WORLD_RAY_QUERY_ALPHA_WGSL}

@group(1) @binding(0) var<uniform> traceParams: HwrtShadowTraceParams;
@group(1) @binding(1) var sceneDepth: texture_depth_2d;
@group(1) @binding(2) var normalRoughness: texture_2d<u32>;
@group(1) @binding(3) var rawShadowOut: texture_storage_2d<rgba16float, write>;

fn decodeShadowGBufferNormal(packed: vec2u) -> vec3f {
  let xyz = vec3f(
    f32(packed.x & 1023u),
    f32((packed.x >> 10u) & 1023u),
    f32((packed.x >> 20u) & 1023u),
  ) * (2.0 / 1023.0) - 1.0;
  let len = length(xyz);
  return select(vec3f(0.0, 1.0, 0.0), xyz / len, len > 1e-5);
}

fn hwrtShadowIgn(pixel: vec2f, sampleIdx: u32) -> vec2f {
  let s = f32(sampleIdx);
  let u = fract(52.9829189 * fract(dot(pixel + vec2f(s * 5.588238, s * 3.171573), vec2f(0.06711056, 0.00583715))));
  let v = fract(u * 0.7548776662 + s * 0.5698402909 + 0.1372549);
  return vec2f(u, v);
}

fn hwrtShadowDiskSample(uv: vec2f) -> vec2f {
  let a = 2.0 * uv.x - 1.0;
  let b = 2.0 * uv.y - 1.0;
  if (a == 0.0 && b == 0.0) { return vec2f(0.0); }
  var r = 0.0;
  var phi = 0.0;
  if (abs(a) > abs(b)) {
    r = a;
    phi = 0.785398163 * (b / a);
  } else {
    r = b;
    phi = 1.570796327 - 0.785398163 * (a / b);
  }
  return vec2f(r * cos(phi), r * sin(phi));
}

fn hwrtShadowBasis(dir: vec3f) -> mat2x3<f32> {
  let up = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0), abs(dir.y) < 0.99);
  let t = normalize(cross(up, dir));
  let b = cross(dir, t);
  return mat2x3<f32>(t, b);
}

fn hwrtTraceSingleShadowRay(
  origin: vec3f,
  dir: vec3f,
  tMin: f32,
  tMax: f32,
  allOpaque: bool,
  terminateOnFirstHit: bool,
) -> vec2f {
  // Returns vec2f(visibility [0 or 1], hitDistance).
  if (traversalInstances[0].x != 0u) { return vec2f(1.0, tMax); }
  let flags = select(0u, 0x4u, allOpaque && terminateOnFirstHit);
  var rq: ray_query;
  rayQueryInitialize(&rq, worldTlas, RayDesc(flags, 0xffu, tMin, tMax, origin, dir));
  loop {
    if (!rayQueryProceed(&rq)) { break; }
    let cand = rayQueryGetCandidateIntersection(&rq);
    if (cand.kind != RAY_QUERY_INTERSECTION_TRIANGLE) { continue; }
    if (allOpaque) {
      rayQueryConfirmIntersection(&rq);
    } else {
      let cov = worldRayQueryCandidateCoverage(cand.instance_custom_data, cand.primitive_index, cand.barycentrics);
      if (cov != 0u) {
        rayQueryConfirmIntersection(&rq);
      }
    }
  }
  let committed = rayQueryGetCommittedIntersection(&rq);
  if (committed.kind == RAY_QUERY_INTERSECTION_NONE) {
    return vec2f(1.0, tMax);
  }
  return vec2f(0.0, committed.t);
}

@compute @workgroup_size(8, 8)
fn hwrtTraceDirectionalShadow(@builtin(global_invocation_id) gid: vec3u) {
  let width = traceParams.viewportAndFrame.x;
  let height = traceParams.viewportAndFrame.y;
  if (gid.x >= width || gid.y >= height) { return; }
  let pixel = vec2i(i32(gid.x), i32(gid.y));
  let depth = textureLoad(sceneDepth, pixel, 0);
  if (depth <= 0.0) {
    textureStore(rawShadowOut, pixel, vec4f(1.0, 0.0, 0.0, 0.0));
    return;
  }
  let packedN = textureLoad(normalRoughness, pixel, 0).rg;
  let normal = decodeShadowGBufferNormal(packedN);
  let uv = (vec2f(gid.xy) + vec2f(0.5)) / vec2f(f32(width), f32(height));
  let ndc = vec3f(uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), depth);
  let homo = traceParams.invViewProj * vec4f(ndc, 1.0);
  let invW = 1.0 / max(abs(homo.w), 1e-6);
  let worldPos = homo.xyz * invW * select(1.0, -1.0, homo.w < 0.0);
  let linearDepth = invW;
  let toLight = normalize(traceParams.lightDirAndTanRadius.xyz);
  let tanRadius = max(traceParams.lightDirAndTanRadius.w, 0.0);
  let nDotL = dot(normal, toLight);
  if (nDotL <= -0.05) {
    textureStore(rawShadowOut, pixel, vec4f(0.0, 0.0, linearDepth, 1.0));
    return;
  }
  let normalBias = traceParams.biasAndRange.x;
  let viewBias = traceParams.biasAndRange.y;
  let maxDist = traceParams.biasAndRange.z;
  let slopeBias = normalBias * (1.0 + (1.0 - max(nDotL, 0.0)) * 2.0);
  let origin = worldPos + normal * (slopeBias + linearDepth * viewBias);
  let allOpaque = traversalInstances[0].y == 0u;
  let spp = clamp((traceParams.viewportAndFrame.w >> 1u) & 7u, 1u, 4u);
  let frameSeed = traceParams.viewportAndFrame.z & 63u;
  let basis = hwrtShadowBasis(toLight);
  var visSum = 0.0;
  var minHitDist = 1e6;
  var hitCount = 0.0;
  let hardRay = tanRadius <= 1e-5;
  for (var s = 0u; s < spp; s = s + 1u) {
    var dir = toLight;
    if (!hardRay) {
      let rnd = hwrtShadowIgn(vec2f(gid.xy), frameSeed * 4u + s);
      let disk = hwrtShadowDiskSample(rnd) * tanRadius;
      dir = normalize(toLight + basis[0] * disk.x + basis[1] * disk.y);
    }
    let res = hwrtTraceSingleShadowRay(origin, dir, 0.002, maxDist, allOpaque, hardRay);
    visSum += res.x;
    if (res.x < 0.5) {
      minHitDist = min(minHitDist, res.y);
      hitCount += 1.0;
    }
  }
  let vis = visSum / f32(spp);
  let closestHitDist = select(0.0, minHitDist, hitCount > 0.0);
  textureStore(rawShadowOut, pixel, vec4f(vis, closestHitDist, linearDepth, 1.0));
}

fn hwrtReconstructWorldPos(pixel: vec2i, width: u32, height: u32, depth: f32, invViewProj: mat4x4f) -> vec3f {
  let uv = (vec2f(pixel) + vec2f(0.5)) / vec2f(f32(width), f32(height));
  let ndc = vec3f(uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), depth);
  let homo = invViewProj * vec4f(ndc, 1.0);
  return homo.xyz / max(abs(homo.w), 1e-6) * select(1.0, -1.0, homo.w < 0.0);
}

struct HwrtShadowTemporalParams {
  invViewProj: mat4x4f,
  prevViewProj: mat4x4f,
  viewportAndFlags: vec4u,
  params: vec4f,
}

@group(0) @binding(0) var<uniform> temporalParams: HwrtShadowTemporalParams;
@group(0) @binding(1) var rawShadowIn: texture_2d<f32>;
@group(0) @binding(2) var prevHistoryIn: texture_2d<f32>;
@group(0) @binding(3) var temporalNormalRoughness: texture_2d<u32>;
@group(0) @binding(4) var temporalSceneDepth: texture_depth_2d;
@group(0) @binding(5) var temporalShadowOut: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8)
fn hwrtTemporalDirectionalShadow(@builtin(global_invocation_id) gid: vec3u) {
  let width = temporalParams.viewportAndFlags.x;
  let height = temporalParams.viewportAndFlags.y;
  if (gid.x >= width || gid.y >= height) { return; }
  let pixel = vec2i(i32(gid.x), i32(gid.y));
  let raw = textureLoad(rawShadowIn, pixel, 0);
  if (raw.a < 0.5) {
    textureStore(temporalShadowOut, pixel, vec4f(1.0, 0.0, 0.0, 0.0));
    return;
  }
  let centerDepthVal = textureLoad(temporalSceneDepth, pixel, 0);
  if (centerDepthVal <= 0.0) {
    textureStore(temporalShadowOut, pixel, vec4f(1.0, 0.0, 0.0, 0.0));
    return;
  }
  let linearDepth = max(raw.b, 1e-4);
  let centerN = decodeShadowGBufferNormal(textureLoad(temporalNormalRoughness, pixel, 0).rg);
  let worldPos = hwrtReconstructWorldPos(pixel, width, height, centerDepthVal, temporalParams.invViewProj);
  let planeTol = max(linearDepth * 0.02, 0.025);

  // 3x3 plane-aware moments + closest-occluder penumbra dilation so both lit and
  // shadowed sides of a soft shadow edge share the same symmetric penumbra width.
  var m1 = raw.r;
  var m2 = raw.r * raw.r;
  var nCount = 1.0;
  var minPosHit = select(1e6, raw.g, raw.g > 0.0);
  let maxCoord = vec2i(i32(width) - 1, i32(height) - 1);
  for (var dy = -1; dy <= 1; dy = dy + 1) {
    for (var dx = -1; dx <= 1; dx = dx + 1) {
      if (dx == 0 && dy == 0) { continue; }
      let q = clamp(pixel + vec2i(dx, dy), vec2i(0), maxCoord);
      let sVal = textureLoad(rawShadowIn, q, 0);
      if (sVal.a < 0.5) { continue; }
      let qDepth = textureLoad(temporalSceneDepth, q, 0);
      if (qDepth <= 0.0) { continue; }
      let qN = decodeShadowGBufferNormal(textureLoad(temporalNormalRoughness, q, 0).rg);
      if (dot(centerN, qN) < 0.85) { continue; }
      let qPos = hwrtReconstructWorldPos(q, width, height, qDepth, temporalParams.invViewProj);
      let planeDist = abs(dot(qPos - worldPos, centerN));
      if (planeDist > planeTol) { continue; }
      m1 += sVal.r;
      m2 += sVal.r * sVal.r;
      nCount += 1.0;
      if (sVal.g > 0.0) {
        minPosHit = min(minPosHit, sVal.g);
      }
    }
  }
  let mean = m1 / nCount;
  let variance = max(m2 / nCount - mean * mean, 0.0);
  let sigma = sqrt(variance);
  let dilatedHitDist = select(0.0, minPosHit, minPosHit < 1e5);

  let historyValid = temporalParams.viewportAndFlags.z != 0u;
  let depthRelTol = temporalParams.params.y;
  let maxHistory = max(temporalParams.params.z, 1.0);
  let clipK = temporalParams.params.w;

  var outVis = raw.r;
  var outHitDist = dilatedHitDist;
  var outCount = 1.0;

  if (historyValid) {
    let prevClip = temporalParams.prevViewProj * vec4f(worldPos, 1.0);
    if (prevClip.w > 1e-4) {
      let prevNdc = prevClip.xy / prevClip.w;
      let prevUv = prevNdc * vec2f(0.5, -0.5) + vec2f(0.5, 0.5);
      if (prevUv.x >= 0.0 && prevUv.x <= 1.0 && prevUv.y >= 0.0 && prevUv.y <= 1.0) {
        let fCoord = prevUv * vec2f(f32(width), f32(height)) - vec2f(0.5);
        let base = vec2i(floor(fCoord));
        let frac = clamp(fCoord - floor(fCoord), vec2f(0.0), vec2f(1.0));
        let expectedPrevDepth = prevClip.w;
        var hVis = 0.0;
        var hHit = 0.0;
        var hHitW = 0.0;
        var hCount = 0.0;
        var wSum = 0.0;
        for (var oy = 0; oy <= 1; oy = oy + 1) {
          for (var ox = 0; ox <= 1; ox = ox + 1) {
            let q = clamp(base + vec2i(ox, oy), vec2i(0), maxCoord);
            let h = textureLoad(prevHistoryIn, q, 0);
            if (h.a < 0.5) { continue; }
            let relDepth = abs(h.b - expectedPrevDepth) / max(expectedPrevDepth, 0.1);
            if (relDepth > depthRelTol) { continue; }
            let wx = select(1.0 - frac.x, frac.x, ox == 1);
            let wy = select(1.0 - frac.y, frac.y, oy == 1);
            let bw = wx * wy;
            hVis += h.r * bw;
            hCount += h.a * bw;
            wSum += bw;
            if (h.g > 0.0) {
              hHit += h.g * bw;
              hHitW += bw;
            }
          }
        }
        if (wSum > 0.01) {
          let histVis = hVis / wSum;
          let histCount = hCount / wSum;
          let histHit = select(0.0, hHit / hHitW, hHitW > 0.01);
          let clampMin = clamp(mean - clipK * sigma, 0.0, 1.0);
          let clampMax = clamp(mean + clipK * sigma, 0.0, 1.0);
          let clampedVis = clamp(histVis, clampMin, clampMax);
          outCount = min(histCount + 1.0, maxHistory);
          let alpha = max(1.0 / outCount, 1.0 / maxHistory);
          outVis = mix(clampedVis, raw.r, alpha);
          if (dilatedHitDist > 0.0 && histHit > 0.0) {
            outHitDist = mix(histHit, dilatedHitDist, alpha);
          } else if (dilatedHitDist > 0.0) {
            outHitDist = dilatedHitDist;
          } else {
            outHitDist = histHit * 0.85;
          }
        }
      }
    }
  }
  textureStore(temporalShadowOut, pixel, vec4f(outVis, outHitDist, linearDepth, outCount));
}

struct HwrtShadowDenoiseParams {
  invViewProj: mat4x4f,
  viewportStepWrite: vec4u,
  sigmas: vec4f,
}

@group(0) @binding(0) var<uniform> denoiseParams: HwrtShadowDenoiseParams;
@group(0) @binding(1) var shadowInput: texture_2d<f32>;
@group(0) @binding(2) var denoiseNormalRoughness: texture_2d<u32>;
@group(0) @binding(3) var denoiseSceneDepth: texture_depth_2d;
@group(0) @binding(4) var shadowOutput: texture_storage_2d<rgba16float, write>;
@group(0) @binding(5) var<storage, read_write> diffuseGiBaseline: array<u32>;

@compute @workgroup_size(8, 8)
fn hwrtDenoiseDirectionalShadow(@builtin(global_invocation_id) gid: vec3u) {
  let width = denoiseParams.viewportStepWrite.x;
  let height = denoiseParams.viewportStepWrite.y;
  if (gid.x >= width || gid.y >= height) { return; }
  let pixel = vec2i(i32(gid.x), i32(gid.y));
  let center = textureLoad(shadowInput, pixel, 0);
  let writeBaseline = denoiseParams.viewportStepWrite.w != 0u;
  if (center.a < 0.5) {
    textureStore(shadowOutput, pixel, center);
    if (writeBaseline) {
      diffuseGiBaseline[(gid.y * width + gid.x) * 3u] = bitcast<u32>(1.0);
    }
    return;
  }
  let centerDepthVal = textureLoad(denoiseSceneDepth, pixel, 0);
  if (centerDepthVal <= 0.0) {
    textureStore(shadowOutput, pixel, center);
    if (writeBaseline) {
      diffuseGiBaseline[(gid.y * width + gid.x) * 3u] = bitcast<u32>(center.r);
    }
    return;
  }
  let step = i32(max(denoiseParams.viewportStepWrite.z, 1u));
  let planeSigma = max(denoiseParams.sigmas.x, 1e-4);
  let normalPower = max(denoiseParams.sigmas.y, 1.0);
  let tanRadius = max(denoiseParams.sigmas.z, 0.0);
  let centerN = decodeShadowGBufferNormal(textureLoad(denoiseNormalRoughness, pixel, 0).rg);
  let centerDepth = max(center.b, 1e-4);
  let centerPos = hwrtReconstructWorldPos(pixel, width, height, centerDepthVal, denoiseParams.invViewProj);
  // Symmetric contact-hardening footprint driven by temporally accumulated & dilated
  // closest occluder distance: crisp near contact, smooth across wide penumbra.
  let penumbraNorm = clamp((center.g * tanRadius) / max(centerDepth * 0.0025, 0.004), 0.0, 1.0);
  let filterMix = select(0.0, clamp(penumbraNorm, 0.15, 1.0), tanRadius > 1e-5 && center.g > 0.0);
  if (filterMix <= 0.0) {
    textureStore(shadowOutput, pixel, center);
    if (writeBaseline) {
      diffuseGiBaseline[(gid.y * width + gid.x) * 3u] = bitcast<u32>(clamp(center.r, 0.0, 1.0));
    }
    return;
  }
  var accumVis = center.r;
  var accumHit = center.g;
  var weightSum = 1.0;
  let wKernel = array<f32, 3>(0.5, 1.0, 0.5);
  let maxCoord = vec2i(i32(width) - 1, i32(height) - 1);
  let planeDenom = max(centerDepth * planeSigma, 0.015);
  for (var dy = -1; dy <= 1; dy = dy + 1) {
    for (var dx = -1; dx <= 1; dx = dx + 1) {
      if (dx == 0 && dy == 0) { continue; }
      let q = clamp(pixel + vec2i(dx * step, dy * step), vec2i(0), maxCoord);
      let sampleVal = textureLoad(shadowInput, q, 0);
      if (sampleVal.a < 0.5) { continue; }
      let qDepthVal = textureLoad(denoiseSceneDepth, q, 0);
      if (qDepthVal <= 0.0) { continue; }
      let sampleN = decodeShadowGBufferNormal(textureLoad(denoiseNormalRoughness, q, 0).rg);
      let qPos = hwrtReconstructWorldPos(q, width, height, qDepthVal, denoiseParams.invViewProj);
      let planeDist = abs(dot(qPos - centerPos, centerN));
      let wPlane = exp(-planeDist / planeDenom);
      let wNormal = pow(max(dot(centerN, sampleN), 0.0), normalPower);
      let wSpatial = wKernel[u32(dx + 1)] * wKernel[u32(dy + 1)] * filterMix;
      let w = wSpatial * wPlane * wNormal;
      accumVis += sampleVal.r * w;
      accumHit += sampleVal.g * w;
      weightSum += w;
    }
  }
  let outVis = clamp(accumVis / max(weightSum, 1e-5), 0.0, 1.0);
  let outHit = max(accumHit / max(weightSum, 1e-5), 0.0);
  textureStore(shadowOutput, pixel, vec4f(outVis, outHit, center.b, center.a));
  if (writeBaseline) {
    diffuseGiBaseline[(gid.y * width + gid.x) * 3u] = bitcast<u32>(outVis);
  }
}
`;

export interface HwrtDirectionalShadowOptions {
  /** Sun angular radius in radians (0 = crisp hard shadow, ~0.00465 = realistic solar disk). */
  readonly sunAngularRadius?: number;
  /** Rays per pixel (1..4, default 1). */
  readonly samplesPerPixel?: number;
  /** A-Trous edge-preserving bilateral denoise passes (0..3, default 2). */
  readonly denoisePasses?: number;
  /** World-space normal offset bias (default 0.015). */
  readonly normalBias?: number;
  /** View-distance-scaled normal bias (default 0.0015). */
  readonly viewBias?: number;
  /** Maximum shadow trace distance in world units (default 250). */
  readonly maxDistance?: number;
}

export interface HwrtDirectionalShadowRecordInput {
  readonly width: number;
  readonly height: number;
  readonly invViewProj: Float32Array;
  /** Optional current-frame jittered view-projection matrix for temporal history reprojection. */
  readonly viewProj?: Float32Array;
  /** Direction pointing TOWARD the directional light (unit vector). */
  readonly toLight: readonly [number, number, number];
  readonly frameIndex: number;
  readonly acceleration: Pick<
    WorldAcceleration,
    'tlas' | 'alphaMeta' | 'alphaAtlas' | 'traversalInstances'
  >;
  readonly sceneDepth?: TextureView;
  readonly normalRoughness: TextureView;
  /** Optional deferred `diffuseGiBaseline` storage buffer to write final visibility directly. */
  readonly diffuseGiBaseline?: Buffer;
  readonly options?: HwrtDirectionalShadowOptions;
}

export interface HwrtDirectionalShadowOwner {
  /** Record trace + temporal accumulation + A-Trous bilateral denoise; returns the final shadow texture & view. */
  record(
    encoder: RhiCommandEncoder,
    input: HwrtDirectionalShadowRecordInput,
  ): Result<
    { readonly texture: Texture; readonly view: TextureView },
    RhiError | RayReferenceError
  >;
  /** Encode the ray-trace stage onto an existing RenderGraph compute pass. */
  recordTracePass(
    pass: RhiComputePassEncoder,
    input: HwrtDirectionalShadowRecordInput,
  ): Result<void, RhiError | RayReferenceError>;
  /** Encode the temporal reprojection & variance-guided accumulation stage onto a compute pass. */
  recordTemporalPass(
    pass: RhiComputePassEncoder,
    input: HwrtDirectionalShadowRecordInput,
  ): Result<void, RhiError | RayReferenceError>;
  /** Encode one A-Trous denoise stage (`passIndex` in `0..totalPasses-1`) onto a compute pass. */
  recordDenoisePass(
    pass: RhiComputePassEncoder,
    passIndex: number,
    totalPasses: number,
    input: HwrtDirectionalShadowRecordInput,
  ): Result<void, RhiError | RayReferenceError>;
  dispose(): void;
}

interface PooledShadowTargets {
  width: number;
  height: number;
  texA: Texture;
  viewA: TextureView;
  texB: Texture;
  viewB: TextureView;
  histA: Texture;
  histViewA: TextureView;
  histB: Texture;
  histViewB: TextureView;
}

/** Create host owner for real-time Hardware Ray-Traced Direct Shadows + temporal/bilateral denoiser. */
export function createHwrtDirectionalShadow(
  device: RhiDevice,
  module: ShaderModule,
): Result<HwrtDirectionalShadowOwner, RhiError> {
  const worldLayout = device.createBindGroupLayout({
    label: 'hwrt.shadow.world.bgl',
    entries: [
      { binding: 0, visibility: 4, accelerationStructure: {} },
      { binding: 1, visibility: 4, texture: { sampleType: 'uint', viewDimension: '2d' } },
      { binding: 2, visibility: 4, buffer: { type: 'read-only-storage' } },
      {
        binding: 4,
        visibility: 4,
        texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
      },
    ],
  });
  if (!worldLayout.ok) return worldLayout;

  const traceLayout = device.createBindGroupLayout({
    label: 'hwrt.shadow.trace.bgl',
    entries: [
      { binding: 0, visibility: 4, buffer: { type: 'uniform' } },
      { binding: 1, visibility: 4, texture: { sampleType: 'depth', viewDimension: '2d' } },
      { binding: 2, visibility: 4, texture: { sampleType: 'uint', viewDimension: '2d' } },
      {
        binding: 3,
        visibility: 4,
        storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' },
      },
    ],
  });
  if (!traceLayout.ok) return traceLayout;

  const temporalLayout = device.createBindGroupLayout({
    label: 'hwrt.shadow.temporal.bgl',
    entries: [
      { binding: 0, visibility: 4, buffer: { type: 'uniform' } },
      {
        binding: 1,
        visibility: 4,
        texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
      },
      {
        binding: 2,
        visibility: 4,
        texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
      },
      { binding: 3, visibility: 4, texture: { sampleType: 'uint', viewDimension: '2d' } },
      { binding: 4, visibility: 4, texture: { sampleType: 'depth', viewDimension: '2d' } },
      {
        binding: 5,
        visibility: 4,
        storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' },
      },
    ],
  });
  if (!temporalLayout.ok) return temporalLayout;

  const denoiseLayout = device.createBindGroupLayout({
    label: 'hwrt.shadow.denoise.bgl',
    entries: [
      { binding: 0, visibility: 4, buffer: { type: 'uniform' } },
      {
        binding: 1,
        visibility: 4,
        texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
      },
      { binding: 2, visibility: 4, texture: { sampleType: 'uint', viewDimension: '2d' } },
      { binding: 3, visibility: 4, texture: { sampleType: 'depth', viewDimension: '2d' } },
      {
        binding: 4,
        visibility: 4,
        storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' },
      },
      { binding: 5, visibility: 4, buffer: { type: 'storage' } },
    ],
  });
  if (!denoiseLayout.ok) return denoiseLayout;

  const tracePipeLayout = device.createPipelineLayout({
    bindGroupLayouts: [worldLayout.value, traceLayout.value],
  });
  if (!tracePipeLayout.ok) return tracePipeLayout;
  const temporalPipeLayout = device.createPipelineLayout({
    bindGroupLayouts: [temporalLayout.value],
  });
  if (!temporalPipeLayout.ok) return temporalPipeLayout;
  const denoisePipeLayout = device.createPipelineLayout({
    bindGroupLayouts: [denoiseLayout.value],
  });
  if (!denoisePipeLayout.ok) return denoisePipeLayout;

  const tracePipeline = device.createComputePipeline({
    label: 'hwrt.shadow.trace',
    layout: tracePipeLayout.value,
    compute: { module, entryPoint: 'hwrtTraceDirectionalShadow' },
  });
  if (!tracePipeline.ok) return tracePipeline;
  const temporalPipeline = device.createComputePipeline({
    label: 'hwrt.shadow.temporal',
    layout: temporalPipeLayout.value,
    compute: { module, entryPoint: 'hwrtTemporalDirectionalShadow' },
  });
  if (!temporalPipeline.ok) return temporalPipeline;
  const denoisePipeline = device.createComputePipeline({
    label: 'hwrt.shadow.denoise',
    layout: denoisePipeLayout.value,
    compute: { module, entryPoint: 'hwrtDenoiseDirectionalShadow' },
  });
  if (!denoisePipeline.ok) return denoisePipeline;

  const traceUniform = device.createBuffer({
    label: 'hwrt.shadow.trace.params',
    size: 112,
    usage: UNIFORM | COPY_DST,
  });
  if (!traceUniform.ok) return traceUniform;
  const temporalUniform = device.createBuffer({
    label: 'hwrt.shadow.temporal.params',
    size: 160,
    usage: UNIFORM | COPY_DST,
  });
  if (!temporalUniform.ok) {
    device.destroyBuffer(traceUniform.value);
    return temporalUniform;
  }
  const denoiseUniforms: Buffer[] = [];
  for (let i = 0; i < 3; i++) {
    const u = device.createBuffer({
      label: `hwrt.shadow.denoise.params.${i}`,
      size: 96,
      usage: UNIFORM | COPY_DST,
    });
    if (!u.ok) {
      device.destroyBuffer(traceUniform.value);
      device.destroyBuffer(temporalUniform.value);
      for (const b of denoiseUniforms) device.destroyBuffer(b);
      return u;
    }
    denoiseUniforms.push(u.value);
  }
  const dummyBaseline = device.createBuffer({
    label: 'hwrt.shadow.dummy-baseline',
    size: 16,
    usage: STORAGE | COPY_DST,
  });
  if (!dummyBaseline.ok) {
    device.destroyBuffer(traceUniform.value);
    device.destroyBuffer(temporalUniform.value);
    for (const b of denoiseUniforms) device.destroyBuffer(b);
    return dummyBaseline;
  }

  return ok(
    buildShadowOwner(device, {
      worldLayout: worldLayout.value,
      traceLayout: traceLayout.value,
      temporalLayout: temporalLayout.value,
      denoiseLayout: denoiseLayout.value,
      tracePipeline: tracePipeline.value,
      temporalPipeline: temporalPipeline.value,
      denoisePipeline: denoisePipeline.value,
      traceUniform: traceUniform.value,
      temporalUniform: temporalUniform.value,
      denoiseUniforms,
      dummyBaseline: dummyBaseline.value,
    }),
  );
}

interface ShadowOwnerResources {
  readonly worldLayout: BindGroupLayout;
  readonly traceLayout: BindGroupLayout;
  readonly temporalLayout: BindGroupLayout;
  readonly denoiseLayout: BindGroupLayout;
  readonly tracePipeline: ComputePipeline;
  readonly temporalPipeline: ComputePipeline;
  readonly denoisePipeline: ComputePipeline;
  readonly traceUniform: Buffer;
  readonly temporalUniform: Buffer;
  readonly denoiseUniforms: readonly Buffer[];
  readonly dummyBaseline: Buffer;
}

function buildShadowOwner(
  device: RhiDevice,
  res: ShadowOwnerResources,
): HwrtDirectionalShadowOwner {
  let pooled: PooledShadowTargets | undefined;
  let hasHistory = false;
  let histWriteSlot: 0 | 1 = 0;
  let lastTemporalSlot: 0 | 1 | undefined;
  let prevSunRadius = -1;
  const prevViewProj = new Float32Array(16);
  const prevToLight: [number, number, number] = [0, 0, 0];
  const traceBytes = new ArrayBuffer(112);
  const traceF32 = new Float32Array(traceBytes);
  const traceU32 = new Uint32Array(traceBytes);
  const temporalBytes = new ArrayBuffer(160);
  const temporalF32 = new Float32Array(temporalBytes);
  const temporalU32 = new Uint32Array(temporalBytes);
  const denoiseBytes = new ArrayBuffer(96);
  const denoiseU32 = new Uint32Array(denoiseBytes);
  const denoiseF32 = new Float32Array(denoiseBytes);

  const destroyTargets = () => {
    if (pooled === undefined) return;
    device.destroyTexture(pooled.texA);
    device.destroyTexture(pooled.texB);
    device.destroyTexture(pooled.histA);
    device.destroyTexture(pooled.histB);
    pooled = undefined;
    hasHistory = false;
    lastTemporalSlot = undefined;
  };

  const ensureTargets = (width: number, height: number): Result<PooledShadowTargets, RhiError> => {
    if (pooled !== undefined && pooled.width === width && pooled.height === height)
      return ok(pooled);
    destroyTargets();
    const desc = (label: string) => ({
      label,
      size: { width, height, depthOrArrayLayers: 1 },
      format: 'rgba16float' as const,
      usage: TEX_STORAGE | TEX_TEXTURE_BINDING | TEX_COPY_SRC,
    });
    const texA = device.createTexture(desc('hwrt.shadow.a'));
    if (!texA.ok) return texA;
    const texB = device.createTexture(desc('hwrt.shadow.b'));
    if (!texB.ok) {
      device.destroyTexture(texA.value);
      return texB;
    }
    const histA = device.createTexture(desc('hwrt.shadow.hist.a'));
    if (!histA.ok) {
      device.destroyTexture(texA.value);
      device.destroyTexture(texB.value);
      return histA;
    }
    const histB = device.createTexture(desc('hwrt.shadow.hist.b'));
    if (!histB.ok) {
      device.destroyTexture(texA.value);
      device.destroyTexture(texB.value);
      device.destroyTexture(histA.value);
      return histB;
    }
    const viewA = device.createTextureView(texA.value, { dimension: '2d' });
    const viewB = device.createTextureView(texB.value, { dimension: '2d' });
    const histViewA = device.createTextureView(histA.value, { dimension: '2d' });
    const histViewB = device.createTextureView(histB.value, { dimension: '2d' });
    if (!viewA.ok || !viewB.ok || !histViewA.ok || !histViewB.ok) {
      device.destroyTexture(texA.value);
      device.destroyTexture(texB.value);
      device.destroyTexture(histA.value);
      device.destroyTexture(histB.value);
      return (
        !viewA.ok ? viewA : !viewB.ok ? viewB : !histViewA.ok ? histViewA : histViewB
      ) as Extract<typeof viewA, { ok: false }>;
    }
    pooled = {
      width,
      height,
      texA: texA.value,
      viewA: viewA.value,
      texB: texB.value,
      viewB: viewB.value,
      histA: histA.value,
      histViewA: histViewA.value,
      histB: histB.value,
      histViewB: histViewB.value,
    };
    return ok(pooled);
  };

  const encodeTracePass = (
    pTrace: RhiComputePassEncoder,
    input: HwrtDirectionalShadowRecordInput,
  ): Result<PooledShadowTargets, RhiError | RayReferenceError> => {
    const { width, height } = input;
    if (width < 1 || height < 1 || input.invViewProj.length < 16 || input.sceneDepth === undefined)
      return rayReferenceFailure(
        'hwrt directional shadow requires valid viewport, invViewProj and sceneDepth',
      );
    const targets = ensureTargets(width, height);
    if (!targets.ok) return targets;
    lastTemporalSlot = undefined;
    const opts = input.options;
    const sunRadius = Math.max(0, opts?.sunAngularRadius ?? DEFAULT_HWRT_SUN_ANGULAR_RADIUS);
    const spp = Math.max(1, Math.min(4, Math.floor(opts?.samplesPerPixel ?? 1)));
    traceF32.set(input.invViewProj.subarray(0, 16), 0);
    traceF32[16] = input.toLight[0];
    traceF32[17] = input.toLight[1];
    traceF32[18] = input.toLight[2];
    traceF32[19] = Math.tan(sunRadius);
    traceU32[20] = width >>> 0;
    traceU32[21] = height >>> 0;
    traceU32[22] = input.frameIndex >>> 0;
    traceU32[23] = (spp & 7) << 1;
    traceF32[24] = opts?.normalBias ?? 0.015;
    traceF32[25] = opts?.viewBias ?? 0.0015;
    traceF32[26] = opts?.maxDistance ?? 250;
    traceF32[27] = 1.0;
    const wroteTrace = device.queue.writeBuffer(res.traceUniform, 0, traceBytes);
    if (!wroteTrace.ok) return wroteTrace;

    const worldGroup = device.createBindGroup({
      label: 'hwrt.shadow.world.bg',
      layout: res.worldLayout,
      entries: [
        {
          binding: 0,
          resource: { kind: 'accelerationStructure', value: input.acceleration.tlas },
        },
        { binding: 1, resource: { kind: 'textureView', value: input.acceleration.alphaMeta } },
        {
          binding: 2,
          resource: { kind: 'buffer', value: { buffer: input.acceleration.traversalInstances } },
        },
        { binding: 4, resource: { kind: 'textureView', value: input.acceleration.alphaAtlas } },
      ],
    });
    if (!worldGroup.ok) return worldGroup;

    const traceGroup = device.createBindGroup({
      label: 'hwrt.shadow.trace.bg',
      layout: res.traceLayout,
      entries: [
        { binding: 0, resource: { kind: 'buffer', value: { buffer: res.traceUniform } } },
        { binding: 1, resource: { kind: 'textureView', value: input.sceneDepth } },
        { binding: 2, resource: { kind: 'textureView', value: input.normalRoughness } },
        { binding: 3, resource: { kind: 'textureView', value: targets.value.viewA } },
      ],
    });
    if (!traceGroup.ok) return traceGroup;

    pTrace.setPipeline(res.tracePipeline);
    pTrace.setBindGroup(0, worldGroup.value);
    pTrace.setBindGroup(1, traceGroup.value);
    pTrace.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8), 1);
    return targets;
  };

  const encodeTemporalPass = (
    pTemporal: RhiComputePassEncoder,
    input: HwrtDirectionalShadowRecordInput,
  ): Result<
    { readonly texture: Texture; readonly view: TextureView },
    RhiError | RayReferenceError
  > => {
    const { width, height } = input;
    if (width < 1 || height < 1 || input.invViewProj.length < 16 || input.sceneDepth === undefined)
      return rayReferenceFailure(
        'hwrt directional shadow temporal pass requires valid viewport, invViewProj and sceneDepth',
      );
    const targets = ensureTargets(width, height);
    if (!targets.ok) return targets;
    const sunRadius = Math.max(
      0,
      input.options?.sunAngularRadius ?? DEFAULT_HWRT_SUN_ANGULAR_RADIUS,
    );
    const lightDot =
      prevToLight[0] * input.toLight[0] +
      prevToLight[1] * input.toLight[1] +
      prevToLight[2] * input.toLight[2];
    const canReuseHistory =
      hasHistory &&
      input.viewProj !== undefined &&
      input.viewProj.length >= 16 &&
      lightDot > 0.9999 &&
      Math.abs(sunRadius - prevSunRadius) <= 1e-5;

    const writeSlot = histWriteSlot;
    const prevView = writeSlot === 0 ? targets.value.histViewB : targets.value.histViewA;
    const dstTex = writeSlot === 0 ? targets.value.histA : targets.value.histB;
    const dstView = writeSlot === 0 ? targets.value.histViewA : targets.value.histViewB;

    temporalF32.set(input.invViewProj.subarray(0, 16), 0);
    temporalF32.set(prevViewProj, 16);
    temporalU32[32] = width >>> 0;
    temporalU32[33] = height >>> 0;
    temporalU32[34] = canReuseHistory ? 1 : 0;
    temporalU32[35] = 0;
    temporalF32[36] = Math.tan(sunRadius);
    temporalF32[37] = 0.03;
    temporalF32[38] = 16.0;
    temporalF32[39] = 1.5;
    const wroteT = device.queue.writeBuffer(res.temporalUniform, 0, temporalBytes);
    if (!wroteT.ok) return wroteT;

    const temporalGroup = device.createBindGroup({
      label: 'hwrt.shadow.temporal.bg',
      layout: res.temporalLayout,
      entries: [
        { binding: 0, resource: { kind: 'buffer', value: { buffer: res.temporalUniform } } },
        { binding: 1, resource: { kind: 'textureView', value: targets.value.viewA } },
        { binding: 2, resource: { kind: 'textureView', value: prevView } },
        { binding: 3, resource: { kind: 'textureView', value: input.normalRoughness } },
        { binding: 4, resource: { kind: 'textureView', value: input.sceneDepth } },
        { binding: 5, resource: { kind: 'textureView', value: dstView } },
      ],
    });
    if (!temporalGroup.ok) return temporalGroup;

    pTemporal.setPipeline(res.temporalPipeline);
    pTemporal.setBindGroup(0, temporalGroup.value);
    pTemporal.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8), 1);

    lastTemporalSlot = writeSlot;
    if (input.viewProj !== undefined && input.viewProj.length >= 16) {
      prevViewProj.set(input.viewProj.subarray(0, 16), 0);
      prevToLight[0] = input.toLight[0];
      prevToLight[1] = input.toLight[1];
      prevToLight[2] = input.toLight[2];
      prevSunRadius = sunRadius;
      hasHistory = true;
      histWriteSlot = writeSlot === 0 ? 1 : 0;
    } else {
      hasHistory = false;
    }
    return ok({ texture: dstTex, view: dstView });
  };

  const encodeDenoisePass = (
    pDenoise: RhiComputePassEncoder,
    passIndex: number,
    totalPasses: number,
    input: HwrtDirectionalShadowRecordInput,
  ): Result<
    { readonly texture: Texture; readonly view: TextureView },
    RhiError | RayReferenceError
  > => {
    if (input.sceneDepth === undefined || input.invViewProj.length < 16)
      return rayReferenceFailure(
        'hwrt directional shadow denoise requires valid invViewProj and sceneDepth',
      );
    const targets = ensureTargets(input.width, input.height);
    if (!targets.ok) return targets;
    const sunRadius = Math.max(
      0,
      input.options?.sunAngularRadius ?? DEFAULT_HWRT_SUN_ANGULAR_RADIUS,
    );
    const isLast = passIndex === totalPasses - 1;
    const step = 1 << passIndex;
    // Pass 0 reads the temporally stabilized history buffer (when available) so
    // spatial A-Trous filtering never mutates next frame's temporal history.
    const temporalSrcView =
      lastTemporalSlot === 0
        ? targets.value.histViewA
        : lastTemporalSlot === 1
          ? targets.value.histViewB
          : targets.value.viewA;
    const srcView =
      passIndex === 0
        ? temporalSrcView
        : passIndex % 2 === 0
          ? targets.value.viewA
          : targets.value.viewB;
    const dstTex = passIndex % 2 === 0 ? targets.value.texB : targets.value.texA;
    const dstView = passIndex % 2 === 0 ? targets.value.viewB : targets.value.viewA;
    const baselineBuf = input.diffuseGiBaseline ?? res.dummyBaseline;
    denoiseF32.set(input.invViewProj.subarray(0, 16), 0);
    denoiseU32[16] = input.width >>> 0;
    denoiseU32[17] = input.height >>> 0;
    denoiseU32[18] = step >>> 0;
    denoiseU32[19] = isLast && input.diffuseGiBaseline !== undefined ? 1 : 0;
    denoiseF32[20] = 0.015;
    denoiseF32[21] = 32.0;
    denoiseF32[22] = Math.tan(sunRadius);
    denoiseF32[23] = 0.0;
    const uBuf = res.denoiseUniforms[Math.min(passIndex, res.denoiseUniforms.length - 1)] as Buffer;
    const wroteD = device.queue.writeBuffer(uBuf, 0, denoiseBytes);
    if (!wroteD.ok) return wroteD;
    const denoiseGroup = device.createBindGroup({
      label: `hwrt.shadow.denoise.bg.${passIndex}`,
      layout: res.denoiseLayout,
      entries: [
        { binding: 0, resource: { kind: 'buffer', value: { buffer: uBuf } } },
        { binding: 1, resource: { kind: 'textureView', value: srcView } },
        { binding: 2, resource: { kind: 'textureView', value: input.normalRoughness } },
        { binding: 3, resource: { kind: 'textureView', value: input.sceneDepth } },
        { binding: 4, resource: { kind: 'textureView', value: dstView } },
        { binding: 5, resource: { kind: 'buffer', value: { buffer: baselineBuf } } },
      ],
    });
    if (!denoiseGroup.ok) return denoiseGroup;
    pDenoise.setPipeline(res.denoisePipeline);
    pDenoise.setBindGroup(0, denoiseGroup.value);
    pDenoise.dispatchWorkgroups(Math.ceil(input.width / 8), Math.ceil(input.height / 8), 1);
    return ok({ texture: dstTex, view: dstView });
  };

  return {
    recordTracePass(pass, input) {
      const r = encodeTracePass(pass, input);
      return r.ok ? ok(undefined) : r;
    },
    recordTemporalPass(pass, input) {
      const r = encodeTemporalPass(pass, input);
      return r.ok ? ok(undefined) : r;
    },
    recordDenoisePass(pass, passIndex, totalPasses, input) {
      const r = encodeDenoisePass(pass, passIndex, totalPasses, input);
      return r.ok ? ok(undefined) : r;
    },
    record(encoder, input) {
      const pTrace = encoder.beginComputePass({ label: 'hwrt.shadow.trace' });
      const traced = encodeTracePass(pTrace, input);
      pTrace.end();
      if (!traced.ok) return traced;
      const requestedPasses = Math.max(
        0,
        Math.min(3, Math.floor(input.options?.denoisePasses ?? DEFAULT_HWRT_SHADOW_DENOISE_PASSES)),
      );
      const denoisePasses =
        input.diffuseGiBaseline !== undefined ? Math.max(1, requestedPasses) : requestedPasses;
      let out: { readonly texture: Texture; readonly view: TextureView } = {
        texture: traced.value.texA,
        view: traced.value.viewA,
      };
      if (denoisePasses > 0) {
        const pTemporal = encoder.beginComputePass({ label: 'hwrt.shadow.temporal' });
        const temporal = encodeTemporalPass(pTemporal, input);
        pTemporal.end();
        if (!temporal.ok) return temporal;
        out = temporal.value;
      }
      for (let pass = 0; pass < denoisePasses; pass++) {
        const pDenoise = encoder.beginComputePass({ label: `hwrt.shadow.denoise.${pass}` });
        const denoised = encodeDenoisePass(pDenoise, pass, denoisePasses, input);
        pDenoise.end();
        if (!denoised.ok) return denoised;
        out = denoised.value;
      }
      return ok(out);
    },
    dispose() {
      destroyTargets();
      device.destroyBuffer(res.traceUniform);
      device.destroyBuffer(res.temporalUniform);
      for (const b of res.denoiseUniforms) device.destroyBuffer(b);
      device.destroyBuffer(res.dummyBaseline);
    },
  };
}

/**
 * Adds the opt-in RenderGraph compute passes that trace, temporally accumulate,
 * and plane-aware bilaterally denoise HWRT directional shadows directly into
 * `diffuseGiBaseline` before deferred lighting. Falls back silently to CSM
 * whenever hardware Ray Query is unavailable, disabled, or warming up its TLAS.
 */
export function addDeferredHwrtShadowPass(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  input: {
    readonly depth: GraphTextureView;
    readonly normal: GraphTextureView;
    readonly diffuseGiBaseline: GraphBuffer;
    readonly size: { readonly width: number; readonly height: number };
    readonly denoisePasses?: number;
  },
): Result<void, RenderGraphError> {
  const invViewProj = new Float32Array(16);
  const viewProj = new Float32Array(16);
  const toLight: [number, number, number] = [0, 1, 0];
  const totalDenoise = Math.max(1, Math.min(3, Math.floor(input.denoisePasses ?? 2)));
  const tracePass = graph.addComputePass('hwrt-shadow-trace', {
    accesses: [
      { resource: input.depth, usage: 'sampled-read' },
      { resource: input.normal, usage: 'sampled-read' },
    ],
    encodeDirect: (pass, frame, resources) => {
      const internal = frame as _InternalRenderPipelineContext;
      internal.frameState.hwrtDirectionalShadowActive = false;
      const field = internal.frameState.irradianceField?.ready;
      if (field === undefined || field.traversal !== 'ray-query') return;
      if (!copyLastDisplayViewShadowBasis(invViewProj, toLight, viewProj)) return;
      internal.frameState.hwrtDirectionalShadowActive = field.recordDirectionalShadowPass(
        pass,
        'trace',
        0,
        totalDenoise,
        {
          width: input.size.width,
          height: input.size.height,
          invViewProj,
          viewProj,
          toLight,
          sceneDepth: resources.textureView(input.depth).unwrap(),
          normalRoughness: resources.textureView(input.normal).unwrap(),
        },
      );
    },
  });
  if (!tracePass.ok) return tracePass;
  const temporalPass = graph.addComputePass('hwrt-shadow-temporal', {
    accesses: [
      { resource: input.depth, usage: 'sampled-read' },
      { resource: input.normal, usage: 'sampled-read' },
    ],
    encodeDirect: (pass, frame, resources) => {
      const internal = frame as _InternalRenderPipelineContext;
      if (internal.frameState.hwrtDirectionalShadowActive !== true) return;
      const field = internal.frameState.irradianceField?.ready;
      if (field === undefined || field.traversal !== 'ray-query') {
        internal.frameState.hwrtDirectionalShadowActive = false;
        return;
      }
      const okPass = field.recordDirectionalShadowPass(pass, 'temporal', 0, totalDenoise, {
        width: input.size.width,
        height: input.size.height,
        invViewProj,
        viewProj,
        toLight,
        sceneDepth: resources.textureView(input.depth).unwrap(),
        normalRoughness: resources.textureView(input.normal).unwrap(),
      });
      if (!okPass) internal.frameState.hwrtDirectionalShadowActive = false;
    },
  });
  if (!temporalPass.ok) return temporalPass;
  for (let p = 0; p < totalDenoise; p++) {
    const isLast = p === totalDenoise - 1;
    const denoisePass = graph.addComputePass(`hwrt-shadow-denoise-${p}`, {
      accesses: [
        { resource: input.depth, usage: 'sampled-read' },
        { resource: input.normal, usage: 'sampled-read' },
        ...(isLast ? [{ resource: input.diffuseGiBaseline, usage: 'storage-write' as const }] : []),
      ],
      encodeDirect: (pass, frame, resources) => {
        const internal = frame as _InternalRenderPipelineContext;
        if (internal.frameState.hwrtDirectionalShadowActive !== true) return;
        const field = internal.frameState.irradianceField?.ready;
        if (field === undefined || field.traversal !== 'ray-query') {
          internal.frameState.hwrtDirectionalShadowActive = false;
          return;
        }
        const okPass = field.recordDirectionalShadowPass(pass, 'denoise', p, totalDenoise, {
          width: input.size.width,
          height: input.size.height,
          invViewProj,
          viewProj,
          toLight,
          sceneDepth: resources.textureView(input.depth).unwrap(),
          normalRoughness: resources.textureView(input.normal).unwrap(),
          ...(isLast
            ? { diffuseGiBaseline: resources.buffer(input.diffuseGiBaseline).unwrap() }
            : {}),
        });
        if (!okPass) internal.frameState.hwrtDirectionalShadowActive = false;
      },
    });
    if (!denoisePass.ok) return denoisePass;
  }
  return ok(undefined);
}
