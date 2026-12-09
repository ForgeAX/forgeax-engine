import common from './common.wgsl?raw';
import motionBlur from './motion-blur.wgsl?raw';
import motionBlurCompute from './motion-blur-compute.wgsl?raw';
import temporal from './scene-temporal.wgsl?raw';
import reconstruction from './scene-velocity-reconstruction.wgsl?raw';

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
  taa
    .replace(/^#define_import_path.*$/gm, '')
    .replace('var currentTemporal : texture_2d<f32>;', 'var currentTemporal : texture_2d<u32>;')
    .replace(
      'fn closestCurrentTemporal(pixel : vec2<i32>, dimensions : vec2<i32>) -> TaaCurrentTemporal {',
      `fn closestCurrentTemporal(pixel : vec2<i32>, dimensions : vec2<i32>) -> TaaCurrentTemporal {
        if (params.hasOutputTemporal == 0u) {
          let closest = closestSceneVelocity(pixel, 1, velocityDepth, currentTemporal, velocityView);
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

/** Authoritative per-object scene velocity raster writer consuming scene-temporal.wgsl (Reverse-Z, R32Uint). */
export const SCENE_VELOCITY_WRITER_WGSL = [
  temporal.replace(/^#define_import_path.*$/gm, ''),
  /* wgsl */ `
struct SceneVelocityDrawParams {
  jitteredCurrViewProj : mat4x4<f32>,
  currViewProj : mat4x4<f32>,
  prevViewProj : mat4x4<f32>,
  currModel : mat4x4<f32>,
  prevModel : mat4x4<f32>,
  // x: reactive, y: motionValid (1 or 0), z: near, w: far
  flags : vec4<f32>,
  // x: isOrtho (0 or 1), y/z/w: unused
  projInfo : vec4<f32>,
};

@group(0) @binding(0) var<uniform> u_vel : SceneVelocityDrawParams;

struct VelocityVsIn {
  @location(0) position : vec3<f32>,
};

struct VelocityVsOut {
  @builtin(position) position : vec4<f32>,
  @location(0) currClip : vec4<f32>,
  @location(1) prevClip : vec4<f32>,
};

@vertex
fn vs_scene_velocity(in : VelocityVsIn) -> VelocityVsOut {
  let currWorld = u_vel.currModel * vec4<f32>(in.position, 1.0);
  let prevWorld = u_vel.prevModel * vec4<f32>(in.position, 1.0);
  var out : VelocityVsOut;
  out.position = u_vel.jitteredCurrViewProj * currWorld;
  out.currClip = u_vel.currViewProj * currWorld;
  out.prevClip = u_vel.prevViewProj * prevWorld;
  return out;
}

@fragment
fn fs_scene_velocity(in : VelocityVsOut) -> @location(0) vec2<u32> {
  let temporal = packSceneTemporalV1WithValidity(
    in.currClip,
    in.prevClip,
    vec4<f32>(u_vel.flags.z, u_vel.flags.w, u_vel.projInfo.x, 0.0),
    u_vel.flags.x,
    u_vel.flags.y > 0.5,
  );
  return encodeSceneVelocityRaster(temporal, in.prevClip);
}

@fragment
fn fs_scene_coverage(in : VelocityVsOut) -> @location(0) vec4<f32> {
  return packSceneTemporalV1WithValidity(
    in.currClip,
    in.prevClip,
    vec4<f32>(u_vel.flags.z, u_vel.flags.w, u_vel.projInfo.x, 0.0),
    u_vel.flags.x,
    u_vel.flags.y > 0.5,
  );
}

@fragment
fn fs_temporal_depth(in : VelocityVsOut) -> @location(0) vec4<f32> {
  return packSceneTemporalV1WithValidity(
    in.currClip,
    in.prevClip,
    vec4<f32>(u_vel.flags.z, u_vel.flags.w, u_vel.projInfo.x, 0.0),
    u_vel.flags.x,
    u_vel.flags.y > 0.5,
  );
}
`,
].join('\n');
