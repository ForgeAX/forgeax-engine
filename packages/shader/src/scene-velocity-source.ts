import common from './common.wgsl?raw';
import motionBlur from './motion-blur.wgsl?raw';
import motionBlurCompute from './motion-blur-compute.wgsl?raw';
import temporal from './scene-temporal.wgsl?raw';
import reconstruction from './scene-velocity-reconstruction.wgsl?raw';
import { skinDualQuaternionWgsl } from './skin-dual-quaternion';

export const SCENE_VELOCITY_WITH_DEPTH_OVERRIDE = '64009';

import taa from './taa-resolve.wgsl?raw';

const rawView = common.match(
  /struct AtmosphereMedium\s*\{[\s\S]*?\n\};\s*struct View\s*\{[\s\S]*?\n\};/,
)?.[0];
if (rawView === undefined) throw new Error('Missing scene velocity View declarations');
const view = rawView.replace(/^#ifdef\s+LIGHT_FUNCTION_ATLAS_BINDINGS[\s\S]*?^#endif\s*\n?/gm, '');
export const SCENE_VELOCITY_RECONSTRUCTION_WGSL = [
  view,
  temporal.replace(/^#define_import_path.*$/gm, ''),
  reconstruction,
].join('\n');

export const TAA_SCENE_VELOCITY_WGSL = [
  SCENE_VELOCITY_RECONSTRUCTION_WGSL,
  '@group(1) @binding(14) var velocityDepth : texture_depth_2d;',
  '@group(1) @binding(15) var<uniform> velocityView : View;',
  '@group(1) @binding(16) var postOpaqueDepth : texture_depth_2d;',
  taa
    .replace(/^#define_import_path.*$/gm, '')
    .replace(
      '  prevPreExposureCorrection : f32,\n};',
      '  prevPreExposureCorrection : f32,\n  postOpaqueReactivity : f32,\n};',
    )
    .replace('var currentTemporal : texture_2d<f32>;', 'var currentTemporal : texture_2d<u32>;')
    .replace(
      'fn closestCurrentTemporal(pixel : vec2<i32>, dimensions : vec2<i32>) -> TaaCurrentTemporal {',
      `fn closestCurrentTemporal(pixel : vec2<i32>, dimensions : vec2<i32>) -> TaaCurrentTemporal {
        if (params.hasOutputTemporal == 0u) {
          let closest = closestSceneVelocity(pixel, 1, velocityDepth, currentTemporal, velocityView);
          let vSize = vec2<i32>(textureDimensions(velocityDepth));
          let pSize = vec2<i32>(textureDimensions(postOpaqueDepth));
          let vCoord = clamp(pixel, vec2<i32>(0), vSize - vec2<i32>(1));
          let pCoord = clamp(pixel, vec2<i32>(0), pSize - vec2<i32>(1));
          var opaqueMaxZ = textureLoad(velocityDepth, vCoord, 0);
          var postZ = textureLoad(postOpaqueDepth, pCoord, 0);
          var postMinZ = postZ;
          var postNearest = pCoord;
          for (var dy = -1; dy <= 1; dy++) {
            for (var dx = -1; dx <= 1; dx++) {
              let vq = clamp(vCoord + vec2<i32>(dx, dy), vec2<i32>(0), vSize - vec2<i32>(1));
              opaqueMaxZ = max(opaqueMaxZ, textureLoad(velocityDepth, vq, 0));
              let pq = clamp(pCoord + vec2<i32>(dx, dy), vec2<i32>(0), pSize - vec2<i32>(1));
              let qz = textureLoad(postOpaqueDepth, pq, 0);
              postMinZ = min(postMinZ, qz);
              if (qz > postZ) { postZ = qz; postNearest = pq; }
            }
          }
          // UE 5.8 TemporalAA.usf:2278: keep 3x3 closest-depth dilation for post-opaque water,
          // keep 1px sky-horizon silhouette (postMinZ <= 1e-7) at reactive = 0 for flicker suppression,
          // drive animated waves at BlendFinal = 1/4 (reactive = 1 - 0.75/0.95) via postOpaqueReactivity,
          // and floor static 0-wave mirrors at reactive = 0.05 (~90% accumulation stability).
          if (postZ > opaqueMaxZ + 1e-7) {
            let wUv = (vec2<f32>(postNearest) + 0.5) / vec2<f32>(pSize);
            let wNdc = vec4<f32>(wUv * vec2<f32>(2.0, -2.0) + vec2<f32>(-1.0, 1.0), postZ, 1.0);
            let wHom = velocityView.inverseViewProj * wNdc;
            let wPos = wHom / wHom.w;
            let wInteriorReactive = clamp(max(0.05, params.postOpaqueReactivity), 0.05, 0.85);
            let wReactive = select(wInteriorReactive, 0.0, postMinZ <= 1e-7);
            let wPack = packSceneTemporalV1WithValidity(
              velocityView.temporalCurrentViewProj * wPos,
              velocityView.temporalPreviousViewProj * wPos,
              velocityView.temporalProjection,
              wReactive,
              true,
            );
            return TaaCurrentTemporal(wPack, closest.depthEdge || postMinZ <= 1e-7);
          }
          if (opaqueMaxZ <= 0.0) {
            return TaaCurrentTemporal(taaSkyTemporal(vCoord, vSize, velocityView), false);
          }
          return TaaCurrentTemporal(closest.packed, closest.depthEdge);
        }`,
    )
    .replace(
      'vec2<i32>(textureDimensions(currentOutputTemporal))',
      'vec2<i32>(select(textureDimensions(velocityDepth), textureDimensions(currentOutputTemporal), params.hasOutputTemporal != 0u))',
    ),
].join('\n');

export const MOTION_BLUR_SCENE_VELOCITY_WGSL = [
  SCENE_VELOCITY_RECONSTRUCTION_WGSL,
  'struct FullscreenOutput { @builtin(position) position : vec4<f32>, @location(0) uv : vec2<f32> };',
  'fn fullscreen_triangle(index : u32) -> FullscreenOutput { let uv = vec2<f32>(f32(index & 1u) * 2.0, f32(index & 2u)); return FullscreenOutput(vec4<f32>(uv * vec2<f32>(2.0, -2.0) + vec2<f32>(-1.0, 1.0), 0.0, 1.0), uv); }',
  '@group(0) @binding(4) var velocityDepth : texture_depth_2d;',
  '@group(0) @binding(5) var<uniform> velocityView : View;',
  motionBlur
    .replace(/^#(?:define_import_path|import).*$/gm, '')
    .replaceAll('@group(1)', '@group(0)')
    .replace('flags : u32,', 'flags : u32,\n  @size(16) jitterUv : vec2<f32>,')
    .replace('var sceneTemporal : texture_2d<f32>;', 'var sceneTemporal : texture_2d<u32>;')
    .replace('floor(colorUv *', 'floor((colorUv + params.jitterUv) *')
    .replace(
      'textureLoad(sceneTemporal, samplePixel, 0)',
      'sceneTemporalFromVelocity(samplePixel, velocityDepth, sceneTemporal, velocityView)',
    ),
].join('\n');

/** Authoritative tile-summarized compute Motion Blur WGSL (two entry points: tile_summary, reconstruct). */
export const MOTION_BLUR_COMPUTE_WGSL = motionBlurCompute;

/** Authoritative compute Motion Blur consuming packed R32Uint scene velocity + depth + View UBO. */
export const MOTION_BLUR_COMPUTE_SCENE_VELOCITY_WGSL = [
  SCENE_VELOCITY_RECONSTRUCTION_WGSL,
  '@group(0) @binding(5) var velocityDepth : texture_depth_2d;',
  '@group(0) @binding(6) var<uniform> velocityView : View;',
  motionBlurCompute
    .replace('flags : u32,', 'flags : u32,\n  @size(16) jitterUv : vec2<f32>,')
    .replace('var sceneTemporal : texture_2d<f32>;', 'var sceneTemporal : texture_2d<u32>;')
    .replace(
      'let dimensions = textureDimensions(sceneTemporal);',
      'let dimensions = textureDimensions(currentColor);',
    )
    .replace(
      'let samplePixel = clamp(pixel, vec2<i32>(0), dimensions - vec2<i32>(1));',
      `let size = vec2<i32>(textureDimensions(sceneTemporal));
      let uv = (vec2<f32>(pixel) + 0.5) / vec2<f32>(dimensions) + params.jitterUv;
      let samplePixel = clamp(vec2<i32>(floor(uv * vec2<f32>(size))), vec2<i32>(0), size - vec2<i32>(1));`,
    )
    .replace(
      'textureLoad(sceneTemporal, samplePixel, 0)',
      'sceneTemporalFromVelocity(samplePixel, velocityDepth, sceneTemporal, velocityView)',
    ),
].join('\n');

/** Kernel-ready TAA resolve shader using @group(0) bindings and authoritative taa-resolve.wgsl + scene-velocity-reconstruction.wgsl. */
export const TAA_SCENE_VELOCITY_KERNEL_WGSL = TAA_SCENE_VELOCITY_WGSL.replaceAll(
  '@group(1)',
  '@group(0)',
);

const SCENE_VELOCITY_TEMPORAL_BODY = temporal.replace(/^#define_import_path.*$/gm, '');

const SCENE_VELOCITY_DRAW_COMMON_WGSL = /* wgsl */ `
struct SceneVelocityDrawParams {
  jitteredCurrViewProj : mat4x4<f32>,
  currViewProj : mat4x4<f32>,
  prevViewProj : mat4x4<f32>,
  currModel : mat4x4<f32>,
  prevModel : mat4x4<f32>,
  // x: reactive, y: motionValid (1 or 0), z: near, w: far
  flags : vec4<f32>,
  // x: isOrtho (0 or 1), y: invViewportW (0 => centered fallback), z: invViewportH, w: alphaCutoff
  projInfo : vec4<f32>,
  // UV 2x2 matrix columns matching kernelWgslTransformUv: (m0, m1, m2, m3)
  uvXform0 : vec4<f32>,
  // x: uvOffset.x, y: uvOffset.y, z: surfaceMipBias, w: baseColorAlpha
  uvXform1 : vec4<f32>,
  // x: flipY (1 or 0), y: hasAlphaTex (1 or 0), z: alphaChannel (0..3), w: hasPixelAnimation (1 or 0)
  maskFlags : vec4<f32>,
};

@group(0) @binding(0) var<uniform> u_vel : SceneVelocityDrawParams;

struct VelocityVsOut {
  @builtin(position) @invariant position : vec4<f32>,
  @location(0) clipDelta : vec4<f32>,
};

fn sceneVelocityJitterNdc(raster : mat4x4<f32>, unjittered : mat4x4<f32>) -> vec2<f32> {
  let basisW = vec3<f32>(raster[0].w, raster[1].w, raster[2].w);
  let wSquared = dot(basisW, basisW);
  if (wSquared == 0.0) {
    return raster[3].xy - unjittered[3].xy;
  }
  let d0 = raster[0].xy - unjittered[0].xy;
  let d1 = raster[1].xy - unjittered[1].xy;
  let d2 = raster[2].xy - unjittered[2].xy;
  return (d0 * basisW.x + d1 * basisW.y + d2 * basisW.z) / wSquared;
}

fn sceneVelocityCurrentClip(pos : vec4<f32>) -> vec4<f32> {
  let invW = select(1e-30, pos.w, abs(pos.w) >= 1e-30);
  let clipW = 1.0 / invW;
  let hasViewport = u_vel.projInfo.y > 0.0 && u_vel.projInfo.z > 0.0;
  let rasterUv = select(vec2<f32>(0.5, 0.5), pos.xy * u_vel.projInfo.yz, hasViewport);
  let jitteredNdc = vec2<f32>(rasterUv.x * 2.0 - 1.0, 1.0 - rasterUv.y * 2.0);
  let unjitteredNdc =
    jitteredNdc - sceneVelocityJitterNdc(u_vel.jitteredCurrViewProj, u_vel.currViewProj);
  return vec4<f32>(unjitteredNdc * clipW, pos.z * clipW, clipW);
}

fn sceneVelocityTemporalFromDelta(pos : vec4<f32>, clipDelta : vec4<f32>) -> vec4<f32> {
  let currClip = sceneVelocityCurrentClip(pos);
  let prevClip = currClip - clipDelta;
  return packSceneTemporalV1WithFlags(
    currClip,
    prevClip,
    vec4<f32>(u_vel.flags.z, u_vel.flags.w, u_vel.projInfo.x, 0.0),
    u_vel.flags.x,
    u_vel.flags.y > 0.5,
    u_vel.maskFlags.w > 0.5,
  );
}
`;

const SCENE_VELOCITY_FRAGMENT_ENTRIES_WGSL = /* wgsl */ `
@fragment
fn fs_scene_velocity(in : VelocityVsOut) -> @location(0) vec2<u32> {
  let currClip = sceneVelocityCurrentClip(in.position);
  let prevClip = currClip - in.clipDelta;
  let temporal = packSceneTemporalV1WithFlags(
    currClip,
    prevClip,
    vec4<f32>(u_vel.flags.z, u_vel.flags.w, u_vel.projInfo.x, 0.0),
    u_vel.flags.x,
    u_vel.flags.y > 0.5,
    u_vel.maskFlags.w > 0.5,
  );
  return encodeSceneVelocityRaster(temporal, prevClip);
}

@fragment
fn fs_scene_coverage(in : VelocityVsOut) -> @location(0) vec4<f32> {
  return sceneVelocityTemporalFromDelta(in.position, in.clipDelta);
}

@fragment
fn fs_temporal_depth(in : VelocityVsOut) -> @location(0) vec4<f32> {
  return sceneVelocityTemporalFromDelta(in.position, in.clipDelta);
}

@fragment
fn fs_scene_material_class(in : VelocityVsOut) -> @location(0) vec4<f32> {
  let keep = (in.position.z + in.clipDelta.x) * 0.0;
  let matClass = u32(u_vel.maskFlags.z + 0.5) >> 2u;
  return vec4<f32>(
    f32(matClass) * (1.0 / 255.0),
    select(0.0, 1.0, matClass > 0u),
    0.0,
    1.0 + keep,
  );
}
`;

/** Authoritative per-object scene velocity raster writer consuming scene-temporal.wgsl (Reverse-Z, R32Uint, single-varying clipDelta). */
export const SCENE_VELOCITY_WRITER_WGSL = [
  SCENE_VELOCITY_TEMPORAL_BODY,
  SCENE_VELOCITY_DRAW_COMMON_WGSL,
  /* wgsl */ `
struct VelocityVsIn {
  @location(0) position : vec3<f32>,
};

@vertex
fn vs_scene_velocity(in : VelocityVsIn) -> VelocityVsOut {
  let currWorld = u_vel.currModel * vec4<f32>(in.position, 1.0);
  let prevWorld = u_vel.prevModel * vec4<f32>(in.position, 1.0);
  let currentClip = u_vel.currViewProj * currWorld;
  let previousClip = u_vel.prevViewProj * prevWorld;
  var out : VelocityVsOut;
  out.position = u_vel.jitteredCurrViewProj * currWorld;
  // Equal poses produce bit-exact zero before interpolation; avoids stationary barycentric drift.
  out.clipDelta = currentClip - previousClip;
  return out;
}
`,
  SCENE_VELOCITY_FRAGMENT_ENTRIES_WGSL,
].join('\n');

/** Instanced per-object scene velocity writer reading current & previous per-instance mat4s from slot 1 (WebGPU & WebGL2). */
export const SCENE_VELOCITY_INSTANCED_WGSL = [
  SCENE_VELOCITY_TEMPORAL_BODY,
  SCENE_VELOCITY_DRAW_COMMON_WGSL,
  /* wgsl */ `
struct VelocityInstancedVsIn {
  @location(0) position : vec3<f32>,
  @location(1) currInst0 : vec4<f32>,
  @location(2) currInst1 : vec4<f32>,
  @location(3) currInst2 : vec4<f32>,
  @location(4) currInst3 : vec4<f32>,
  @location(5) prevInst0 : vec4<f32>,
  @location(6) prevInst1 : vec4<f32>,
  @location(7) prevInst2 : vec4<f32>,
  @location(8) prevInst3 : vec4<f32>,
};

@vertex
fn vs_scene_velocity(in : VelocityInstancedVsIn) -> VelocityVsOut {
  let currInst = mat4x4<f32>(in.currInst0, in.currInst1, in.currInst2, in.currInst3);
  let prevInst = mat4x4<f32>(in.prevInst0, in.prevInst1, in.prevInst2, in.prevInst3);
  let localPos = vec4<f32>(in.position, 1.0);
  let currWorld = u_vel.currModel * (currInst * localPos);
  let prevWorld = u_vel.prevModel * (prevInst * localPos);
  let currentClip = u_vel.currViewProj * currWorld;
  let previousClip = u_vel.prevViewProj * prevWorld;
  var out : VelocityVsOut;
  out.position = u_vel.jitteredCurrViewProj * currWorld;
  out.clipDelta = currentClip - previousClip;
  return out;
}
`,
  SCENE_VELOCITY_FRAGMENT_ENTRIES_WGSL,
].join('\n');

function buildSkinnedSceneVelocityWgsl(useUniformPalette: boolean): string {
  const paletteDecls = useUniformPalette
    ? /* wgsl */ `
@group(0) @binding(1) var<uniform> u_curr_joints : array<mat4x4<f32>, 255>;
@group(0) @binding(2) var<uniform> u_prev_joints : array<mat4x4<f32>, 255>;

fn velocitySkinJointIndex(raw : f32) -> u32 {
  return min(u32(max(raw, 0.0)), 254u);
}
`
    : /* wgsl */ `
@group(0) @binding(1) var<storage, read> u_curr_joints : array<mat4x4<f32>>;
@group(0) @binding(2) var<storage, read> u_prev_joints : array<mat4x4<f32>>;

fn velocitySkinJointIndex(raw : f32) -> u32 {
  let count = max(min(arrayLength(&u_curr_joints), arrayLength(&u_prev_joints)), 1u);
  return min(u32(max(raw, 0.0)), count - 1u);
}
`;

  return [
    SCENE_VELOCITY_TEMPORAL_BODY,
    SCENE_VELOCITY_DRAW_COMMON_WGSL,
    paletteDecls,
    /* wgsl */ `
struct VelocitySkinnedVsIn {
  @location(0) position : vec3<f32>,
  @location(4) joints : vec4<f32>,
  @location(5) weights : vec4<f32>,
};

@vertex
fn vs_scene_velocity(in : VelocitySkinnedVsIn) -> VelocityVsOut {
  let j0 = velocitySkinJointIndex(in.joints.x);
  let j1 = velocitySkinJointIndex(in.joints.y);
  let j2 = velocitySkinJointIndex(in.joints.z);
  let j3 = velocitySkinJointIndex(in.joints.w);
  let wSum = in.weights.x + in.weights.y + in.weights.z + in.weights.w;
  let hasWeights = wSum > 1e-6;
  let w = select(vec4<f32>(1.0, 0.0, 0.0, 0.0), in.weights / max(wSum, 1e-6), hasWeights);
  let localPos = vec4<f32>(in.position, 1.0);
  var currSkinned =
    (u_curr_joints[j0] * localPos) * w.x +
    (u_curr_joints[j1] * localPos) * w.y +
    (u_curr_joints[j2] * localPos) * w.z +
    (u_curr_joints[j3] * localPos) * w.w;
${skinDualQuaternionWgsl(
  ['u_curr_joints[j0]', 'u_curr_joints[j1]', 'u_curr_joints[j2]', 'u_curr_joints[j3]'],
  'w',
  (matrix) => `currSkinned = ${matrix} * localPos;`,
)}
  var prevSkinned =
    (u_prev_joints[j0] * localPos) * w.x +
    (u_prev_joints[j1] * localPos) * w.y +
    (u_prev_joints[j2] * localPos) * w.z +
    (u_prev_joints[j3] * localPos) * w.w;
${skinDualQuaternionWgsl(
  ['u_prev_joints[j0]', 'u_prev_joints[j1]', 'u_prev_joints[j2]', 'u_prev_joints[j3]'],
  'w',
  (matrix) => `prevSkinned = ${matrix} * localPos;`,
)}
  let currWorld = u_vel.currModel * select(localPos, vec4<f32>(currSkinned.xyz, 1.0), hasWeights);
  let prevWorld = u_vel.prevModel * select(localPos, vec4<f32>(prevSkinned.xyz, 1.0), hasWeights);
  let currentClip = u_vel.currViewProj * currWorld;
  let previousClip = u_vel.prevViewProj * prevWorld;
  var out : VelocityVsOut;
  out.position = u_vel.jitteredCurrViewProj * currWorld;
  out.clipDelta = currentClip - previousClip;
  return out;
}
`,
    SCENE_VELOCITY_FRAGMENT_ENTRIES_WGSL,
  ].join('\n');
}

/** Skinned scene velocity writer using dual storage joint palettes (`currJoints` & `prevJoints`, single-varying `clipDelta`). */
export const SCENE_VELOCITY_SKINNED_WGSL = buildSkinnedSceneVelocityWgsl(false);

/** WebGL2-compatible skinned scene velocity writer using dual 128-joint uniform palettes (`currJoints` & `prevJoints`, single-varying `clipDelta`). */
export const SCENE_VELOCITY_SKINNED_UNIFORM_WGSL = buildSkinnedSceneVelocityWgsl(true);

/** Alpha-masked scene velocity writer with forward-opaque parity UV cutout discard and single-varying `clipDelta`. */
export const SCENE_VELOCITY_MASKED_WGSL = [
  SCENE_VELOCITY_TEMPORAL_BODY,
  SCENE_VELOCITY_DRAW_COMMON_WGSL,
  /* wgsl */ `
@group(0) @binding(1) var u_albedo_tex : texture_2d<f32>;
@group(0) @binding(2) var u_alpha_sampler : sampler;
@group(0) @binding(3) var u_alpha_tex : texture_2d<f32>;

struct VelocityMaskedVsIn {
  @location(0) position : vec3<f32>,
  @location(2) uv : vec2<f32>,
};

struct VelocityMaskedVsOut {
  @builtin(position) @invariant position : vec4<f32>,
  @location(0) clipDelta : vec4<f32>,
  @location(1) uv : vec2<f32>,
};

fn sceneVelocityTransformUv(uv : vec2<f32>) -> vec2<f32> {
  return vec2<f32>(
    u_vel.uvXform0.x * uv.x + u_vel.uvXform0.z * uv.y + u_vel.uvXform1.x,
    u_vel.uvXform0.y * uv.x + u_vel.uvXform0.w * uv.y + u_vel.uvXform1.y,
  );
}

fn sceneVelocityEvalMaskedAlpha(uv : vec2<f32>) -> f32 {
  let matUv = sceneVelocityTransformUv(uv);
  let flipY = u_vel.maskFlags.x > 0.5;
  let sampleUv = select(matUv, vec2<f32>(matUv.x, 1.0 - matUv.y), flipY);
  let mipBias = clamp(u_vel.uvXform1.z, -16.0, 15.99);
  let tex = textureSampleBias(u_albedo_tex, u_alpha_sampler, sampleUv, mipBias);
  let indTex = textureSampleBias(u_alpha_tex, u_alpha_sampler, sampleUv, mipBias);
  let alphaCh = u32(u_vel.maskFlags.z + 0.5) & 3u;
  let indAlpha = select(
    select(indTex.r, indTex.g, alphaCh == 1u),
    select(indTex.b, indTex.a, alphaCh == 3u),
    alphaCh >= 2u,
  );
  let effTexA = select(tex.a, tex.a * indAlpha, u_vel.maskFlags.y > 0.5);
  return saturate(effTexA * u_vel.uvXform1.w);
}

@vertex
fn vs_scene_velocity_masked(in : VelocityMaskedVsIn) -> VelocityMaskedVsOut {
  let currWorld = u_vel.currModel * vec4<f32>(in.position, 1.0);
  let prevWorld = u_vel.prevModel * vec4<f32>(in.position, 1.0);
  let currentClip = u_vel.currViewProj * currWorld;
  let previousClip = u_vel.prevViewProj * prevWorld;
  var out : VelocityMaskedVsOut;
  out.position = u_vel.jitteredCurrViewProj * currWorld;
  out.clipDelta = currentClip - previousClip;
  out.uv = in.uv;
  return out;
}

@fragment
fn fs_scene_depth_masked(in : VelocityMaskedVsOut) {
  let alpha = sceneVelocityEvalMaskedAlpha(in.uv);
  if (u_vel.projInfo.w > 0.0 && alpha <= u_vel.projInfo.w) {
    discard;
  }
}

@fragment
fn fs_scene_velocity_masked(in : VelocityMaskedVsOut) -> @location(0) vec2<u32> {
  let alpha = sceneVelocityEvalMaskedAlpha(in.uv);
  if (u_vel.projInfo.w > 0.0 && alpha <= u_vel.projInfo.w) {
    discard;
  }
  let currClip = sceneVelocityCurrentClip(in.position);
  let prevClip = currClip - in.clipDelta;
  let temporal = packSceneTemporalV1WithFlags(
    currClip,
    prevClip,
    vec4<f32>(u_vel.flags.z, u_vel.flags.w, u_vel.projInfo.x, 0.0),
    u_vel.flags.x,
    u_vel.flags.y > 0.5,
    u_vel.maskFlags.w > 0.5,
  );
  return encodeSceneVelocityRaster(temporal, prevClip);
}

@fragment
fn fs_scene_coverage_masked(in : VelocityMaskedVsOut) -> @location(0) vec4<f32> {
  let alpha = sceneVelocityEvalMaskedAlpha(in.uv);
  if (u_vel.projInfo.w > 0.0 && alpha <= u_vel.projInfo.w) {
    discard;
  }
  return sceneVelocityTemporalFromDelta(in.position, in.clipDelta);
}

@fragment
fn fs_temporal_depth_masked(in : VelocityMaskedVsOut) -> @location(0) vec4<f32> {
  let alpha = sceneVelocityEvalMaskedAlpha(in.uv);
  if (u_vel.projInfo.w > 0.0 && alpha <= u_vel.projInfo.w) {
    discard;
  }
  return sceneVelocityTemporalFromDelta(in.position, in.clipDelta);
}

@fragment
fn fs_scene_material_class_masked(in : VelocityMaskedVsOut) -> @location(0) vec4<f32> {
  let alpha = sceneVelocityEvalMaskedAlpha(in.uv);
  if (u_vel.projInfo.w > 0.0 && alpha <= u_vel.projInfo.w) {
    discard;
  }
  let keep = (in.position.z + in.clipDelta.x) * 0.0;
  let matClass = u32(u_vel.maskFlags.z + 0.5) >> 2u;
  return vec4<f32>(
    f32(matClass) * (1.0 / 255.0),
    select(0.0, 1.0, matClass > 0u),
    0.0,
    1.0 + keep,
  );
}
`,
].join('\n');

export interface CustomSurfaceSceneVelocityWgslOptions {
  readonly mode: 'rigid' | 'instanced' | 'skinned';
  readonly useUniformPalette?: boolean | undefined;
  readonly extraVec4Count: number;
  readonly helperWgsl: string;
  readonly hasPreviousHook: boolean;
  readonly usesFrameTime: boolean;
}

/**
 * Builds a scene-velocity + Reverse-Z depth shader for a custom `surface_v1` material declaring
 * `deform_vertex` (and optional `deform_vertex_previous`). Preserves exact skinning, instancing,
 * and model transform order; skips previous-frame evaluation in `vs_scene_velocity_depth` and on
 * static deformations.
 */
export function buildCustomSurfaceSceneVelocityWgsl(
  options: CustomSurfaceSceneVelocityWgslOptions,
): string {
  const vec4Count = Math.max(1, options.extraVec4Count);
  const customUniformDecl = /* wgsl */ `
struct CustomVelocityParams {
  timeInfo : vec4<f32>,
  extra : array<vec4<f32>, ${vec4Count}>,
};
@group(0) @binding(3) var<uniform> u_custom_vel : CustomVelocityParams;
`;
  const paletteDecls =
    options.mode !== 'skinned'
      ? ''
      : options.useUniformPalette === true
        ? /* wgsl */ `
@group(0) @binding(1) var<uniform> u_curr_joints : array<mat4x4<f32>, 255>;
@group(0) @binding(2) var<uniform> u_prev_joints : array<mat4x4<f32>, 255>;

fn velocitySkinJointIndex(raw : f32) -> u32 {
  return min(u32(max(raw, 0.0)), 254u);
}
`
        : /* wgsl */ `
@group(0) @binding(1) var<storage, read> u_curr_joints : array<mat4x4<f32>>;
@group(0) @binding(2) var<storage, read> u_prev_joints : array<mat4x4<f32>>;

fn velocitySkinJointIndex(raw : f32) -> u32 {
  let count = max(min(arrayLength(&u_curr_joints), arrayLength(&u_prev_joints)), 1u);
  return min(u32(max(raw, 0.0)), count - 1u);
}
`;

  const vsInStruct =
    options.mode === 'skinned'
      ? /* wgsl */ `
struct CustomVelocityVsIn {
  @location(0) position : vec3<f32>,
  @location(1) normal : vec3<f32>,
  @location(2) uv : vec2<f32>,
  @location(4) joints : vec4<f32>,
  @location(5) weights : vec4<f32>,
};
`
      : options.mode === 'instanced'
        ? /* wgsl */ `
struct CustomVelocityVsIn {
  @location(0) position : vec3<f32>,
  @location(1) normal : vec3<f32>,
  @location(2) uv : vec2<f32>,
  @location(3) currInst0 : vec4<f32>,
  @location(4) currInst1 : vec4<f32>,
  @location(5) currInst2 : vec4<f32>,
  @location(6) currInst3 : vec4<f32>,
  @location(7) prevInst0 : vec4<f32>,
  @location(8) prevInst1 : vec4<f32>,
  @location(9) prevInst2 : vec4<f32>,
  @location(10) prevInst3 : vec4<f32>,
};
`
        : /* wgsl */ `
struct CustomVelocityVsIn {
  @location(0) position : vec3<f32>,
  @location(1) normal : vec3<f32>,
  @location(2) uv : vec2<f32>,
};
`;

  const currDeformWgsl = /* wgsl */ `
  let currSvIn = SurfaceVertexInput(in.position, in.normal, in.uv, in.uv, in.uv, in.uv, in.uv, in.uv, in.uv, in.uv, u_custom_vel.timeInfo.x, 0.0, 0u, 0u);
  let currSvOut = deform_vertex(currSvIn);
  let currLocalPos = vec4<f32>(currSvOut.positionOS, 1.0);
`;
  const prevDeformWgsl = options.hasPreviousHook
    ? /* wgsl */ `
  let prevSvIn = SurfaceVertexInput(in.position, in.normal, in.uv, in.uv, in.uv, in.uv, in.uv, in.uv, in.uv, in.uv, u_custom_vel.timeInfo.y, 0.0, 0u, 0u);
  let prevLocalPos = vec4<f32>(deform_vertex_previous(prevSvIn), 1.0);
`
    : options.usesFrameTime
      ? /* wgsl */ `
  let prevSvIn = SurfaceVertexInput(in.position, in.normal, in.uv, in.uv, in.uv, in.uv, in.uv, in.uv, in.uv, in.uv, u_custom_vel.timeInfo.y, 0.0, 0u, 0u);
  let prevLocalPos = vec4<f32>(deform_vertex(prevSvIn).positionOS, 1.0);
`
      : /* wgsl */ `
  let prevLocalPos = currLocalPos;
`;

  let transformCurrOnly: string;
  let transformCurrPrev: string;
  if (options.mode === 'skinned') {
    const skinPrep = /* wgsl */ `
  let j0 = velocitySkinJointIndex(in.joints.x);
  let j1 = velocitySkinJointIndex(in.joints.y);
  let j2 = velocitySkinJointIndex(in.joints.z);
  let j3 = velocitySkinJointIndex(in.joints.w);
  let wSum = in.weights.x + in.weights.y + in.weights.z + in.weights.w;
  let hasWeights = wSum > 1e-6;
  let w = select(vec4<f32>(1.0, 0.0, 0.0, 0.0), in.weights / max(wSum, 1e-6), hasWeights);
  var currSkinned =
    (u_curr_joints[j0] * currLocalPos) * w.x +
    (u_curr_joints[j1] * currLocalPos) * w.y +
    (u_curr_joints[j2] * currLocalPos) * w.z +
    (u_curr_joints[j3] * currLocalPos) * w.w;
${skinDualQuaternionWgsl(
  ['u_curr_joints[j0]', 'u_curr_joints[j1]', 'u_curr_joints[j2]', 'u_curr_joints[j3]'],
  'w',
  (matrix) => `currSkinned = ${matrix} * currLocalPos;`,
)}
  let currWorld = u_vel.currModel * select(currLocalPos, vec4<f32>(currSkinned.xyz, 1.0), hasWeights);
`;
    transformCurrOnly = skinPrep;
    transformCurrPrev = `${skinPrep}
  var prevSkinned =
    (u_prev_joints[j0] * prevLocalPos) * w.x +
    (u_prev_joints[j1] * prevLocalPos) * w.y +
    (u_prev_joints[j2] * prevLocalPos) * w.z +
    (u_prev_joints[j3] * prevLocalPos) * w.w;
${skinDualQuaternionWgsl(
  ['u_prev_joints[j0]', 'u_prev_joints[j1]', 'u_prev_joints[j2]', 'u_prev_joints[j3]'],
  'w',
  (matrix) => `prevSkinned = ${matrix} * prevLocalPos;`,
)}
  let prevWorld = u_vel.prevModel * select(prevLocalPos, vec4<f32>(prevSkinned.xyz, 1.0), hasWeights);
`;
  } else if (options.mode === 'instanced') {
    transformCurrOnly = /* wgsl */ `
  let currInst = mat4x4<f32>(in.currInst0, in.currInst1, in.currInst2, in.currInst3);
  let currWorld = u_vel.currModel * (currInst * currLocalPos);
`;
    transformCurrPrev = /* wgsl */ `
  let currInst = mat4x4<f32>(in.currInst0, in.currInst1, in.currInst2, in.currInst3);
  let prevInst = mat4x4<f32>(in.prevInst0, in.prevInst1, in.prevInst2, in.prevInst3);
  let currWorld = u_vel.currModel * (currInst * currLocalPos);
  let prevWorld = u_vel.prevModel * (prevInst * prevLocalPos);
`;
  } else {
    transformCurrOnly = /* wgsl */ `
  let currWorld = u_vel.currModel * currLocalPos;
`;
    transformCurrPrev = /* wgsl */ `
  let currWorld = u_vel.currModel * currLocalPos;
  let prevWorld = u_vel.prevModel * prevLocalPos;
`;
  }

  const vertexEntries = /* wgsl */ `
@vertex
fn vs_scene_velocity(in : CustomVelocityVsIn) -> VelocityVsOut {
${currDeformWgsl}${prevDeformWgsl}${transformCurrPrev}
  let currentClip = u_vel.currViewProj * currWorld;
  let previousClip = u_vel.prevViewProj * prevWorld;
  var out : VelocityVsOut;
  out.position = u_vel.jitteredCurrViewProj * currWorld;
  out.clipDelta = currentClip - previousClip;
  return out;
}

@vertex
fn vs_scene_velocity_depth(in : CustomVelocityVsIn) -> VelocityVsOut {
${currDeformWgsl}${transformCurrOnly}
  var out : VelocityVsOut;
  out.position = u_vel.jitteredCurrViewProj * currWorld;
  out.clipDelta = vec4<f32>(0.0);
  return out;
}
`;

  return [
    SCENE_VELOCITY_TEMPORAL_BODY,
    SCENE_VELOCITY_DRAW_COMMON_WGSL,
    customUniformDecl,
    paletteDecls,
    options.helperWgsl,
    vsInStruct,
    vertexEntries,
    SCENE_VELOCITY_FRAGMENT_ENTRIES_WGSL,
  ].join('\n');
}
