// Screen-space sun light shafts after Unreal Engine's directional-light light
// shaft bloom (a mask of thresholded, unoccluded scene color near the light
// in screen space, a radial blur toward the projected light, an additive
// apply) and GPU Gems 3, chapter 13, "Volumetric Light Scattering as a
// Post-Process" (marching from each pixel toward the light). No Unreal code is
// used. Every ray reaches the projected sun: GPU Gems' density < 1 stops rays
// short of the light and its per-sample decay favours the pixel end, which
// leaves a bright clamped blob around a small sun. Two cascaded radial passes,
// as Unreal's repeated blur passes, place samples^2 taps over the whole
// segment; a per-pixel jitter rotating with the temporal frame lets TAA/TSR
// remove the remaining banding.
//
// The plain mean gives every pixel about sourceRadius / distance of the bright
// sky around the sun, so an open sky would wash the whole frame. Like Unreal's
// blur-origin distance mask, (1 - saturate(distance / radius))^2, the result is
// attenuated with screen distance from the projected sun and reaches zero at
// falloffRadius. GPU Gems' per-sample decay attenuates along the ray as well,
// but exponentially, so it never leaves the far frame exactly unchanged; the
// bounded radius does, and both radial passes skip their taps past it.
import type { LightShaftsSnapshot } from '../components/light-shafts';
import type { RenderFeatureFullscreenProgramDeclaration } from './types';

export const LIGHT_SHAFTS_POST_PROCESS_ID = 'forgeax.light-shafts';
export const LIGHT_SHAFTS_MASK_ID = 'forgeax.light-shafts.mask';
export const LIGHT_SHAFTS_MASK_MSAA_ID = 'forgeax.light-shafts.mask.msaa';
export const LIGHT_SHAFTS_BLUR_ID = 'forgeax.light-shafts.blur';
export const LIGHT_SHAFTS_COMPOSITE_ID = 'forgeax.light-shafts.composite';
export const LIGHT_SHAFTS_PARAMS_BYTES = 64;
/** Shader-side loop bound; matches LIGHT_SHAFTS_BOUNDS.samples. */
const LIGHT_SHAFTS_SAMPLE_LIMIT = 64;
/** Fraction of the pixel-to-sun distance where the cascaded taps stop. */
const LIGHT_SHAFTS_REACH = 0.001;
/** Screen-height radius around the projected sun outside which pixels do not emit. */
const LIGHT_SHAFTS_SOURCE_RADIUS = 0.2;

const common = /* wgsl */ `
struct Output {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};
@vertex fn vs_main(@builtin(vertex_index) index: u32) -> Output {
  let uv = vec2<f32>(f32((index << 1u) & 2u), f32(index & 2u));
  return Output(vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, 0.0, 1.0), uv);
}
struct Params {
  sun: vec4<f32>, // sun uv, view fade, width / height
  ray: vec4<f32>, // threshold, max brightness, samples per pass, temporal frame index
  color: vec4<f32>, // tint * intensity * fade, falloff radius in screen heights
  depth: vec4<f32>, // near, far, occlusion depth range, reserved
};
@group(1) @binding(0) var source: texture_2d<f32>;
@group(1) @binding(1) var linearSampler: sampler;
@group(1) @binding(2) var<uniform> params: Params;
`;

// Reverse-Z clears to 0: raw 0 is sky. Far geometry ramps in from half the
// occlusion range so distant terrain or clouds do not cut a hard edge.
function maskSource(multisampled: boolean): string {
  const depthType = multisampled ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const load = multisampled
    ? `0.25 * (unoccluded(textureLoad(sceneDepth, p, 0)) + unoccluded(textureLoad(sceneDepth, p, 1)) +
        unoccluded(textureLoad(sceneDepth, p, 2)) + unoccluded(textureLoad(sceneDepth, p, 3)))`
    : 'unoccluded(textureLoad(sceneDepth, p, 0))';
  return /* wgsl */ `${common}
const SOURCE_RADIUS: f32 = ${LIGHT_SHAFTS_SOURCE_RADIUS};
@group(1) @binding(3) var sceneDepth: ${depthType};
fn unoccluded(raw: f32) -> f32 {
  if (!(raw > 0.0)) {
    return 1.0;
  }
  let near = params.depth.x;
  let far = params.depth.y;
  let distance = near / max(raw + (1.0 - raw) * (near / far), 1e-7);
  let range = params.depth.z;
  return saturate((distance - 0.5 * range) / (0.5 * range));
}
fn openness(p: vec2<i32>) -> f32 {
  return ${load};
}
@fragment fn fs_main(input: Output) -> @location(0) vec4<f32> {
  // Like Unreal, only pixels near the light in screen space may emit, and no
  // radial tap reads past the falloff radius.
  let toSun = (input.uv - params.sun.xy) * vec2<f32>(params.sun.w, 1.0);
  let reach = min(SOURCE_RADIUS, params.color.w);
  if (params.sun.z <= 0.0 || length(toSun) >= reach) {
    return vec4<f32>(0.0, 0.0, 0.0, 1.0);
  }
  // One bilinear color tap and the matching 2x2 depth footprint per texel.
  let color = min(textureSampleLevel(source, linearSampler, input.uv, 0.0).rgb, vec3<f32>(65504.0));
  let luminance = dot(color, vec3<f32>(0.2126, 0.7152, 0.0722));
  let excess = min(max(luminance - params.ray.x, 0.0), params.ray.y);
  let bright = color * (excess / max(luminance, 1e-4));
  let size = vec2<i32>(textureDimensions(sceneDepth));
  let base = vec2<i32>(floor(input.uv * vec2<f32>(size) - 0.5));
  var open = 0.0;
  for (var j = 0; j < 2; j += 1) {
    for (var i = 0; i < 2; i += 1) {
      open += openness(clamp(base + vec2<i32>(i, j), vec2<i32>(0), size - 1));
    }
  }
  let nearSun = 1.0 - smoothstep(0.0, SOURCE_RADIUS, length(toSun));
  return vec4<f32>(bright * (open * 0.25 * nearSun), 1.0);
}
`;
}

// Radial blur is scale-invariant around the sun, so both passes space taps
// geometrically toward it: tap k sits at distance d * r^k. The coarse pass
// uses r = REACH^(1 / samples) and reaches REACH of the pixel distance; the
// fine pass uses r^(1 / samples), so each fine window ends where the next
// coarse tap starts and the samples^2 taps tile the whole segment, densest at
// the sun. Weights proportional to distance make the result the plain linear
// mean of the mask along the pixel-to-sun segment. The coarse pass, the last
// one, applies the radial falloff; past the radius neither pass has a reader.
const blur = /* wgsl */ `${common}
const REACH: f32 = ${LIGHT_SHAFTS_REACH};
fn interleavedGradientNoise(p: vec2<f32>) -> f32 {
  return fract(52.9829189 * fract(dot(p, vec2<f32>(0.06711056, 0.00583715))));
}
fn radial(input: Output, exponent: f32) -> vec4<f32> {
  let fromSun = input.uv - params.sun.xy;
  let falloff = 1.0 - saturate(length(fromSun * vec2<f32>(params.sun.w, 1.0)) / params.color.w);
  if (params.sun.z <= 0.0 || falloff <= 0.0) {
    return vec4<f32>(0.0, 0.0, 0.0, 1.0);
  }
  let count = clamp(params.ray.z, 1.0, ${LIGHT_SHAFTS_SAMPLE_LIMIT}.0);
  let ratio = pow(REACH, exponent);
  let frame = params.ray.w % 64.0;
  let jitter = interleavedGradientNoise(input.position.xy + 5.588238 * frame);
  var factor = pow(ratio, jitter);
  var sum = vec3<f32>(0.0);
  var total = 0.0;
  for (var i = 0u; i < u32(count); i += 1u) {
    let uv = params.sun.xy + fromSun * factor;
    let inside = all(uv >= vec2<f32>(0.0)) && all(uv <= vec2<f32>(1.0));
    let value = textureSampleLevel(source, linearSampler, uv, 0.0).rgb;
    sum += select(vec3<f32>(0.0), value * factor, inside);
    total += factor;
    factor *= ratio;
  }
  return vec4<f32>(sum / max(total, 1e-6), falloff);
}
@fragment fn fs_fine(input: Output) -> @location(0) vec4<f32> {
  let count = clamp(params.ray.z, 1.0, ${LIGHT_SHAFTS_SAMPLE_LIMIT}.0);
  return vec4<f32>(radial(input, 1.0 / (count * count)).rgb, 1.0);
}
@fragment fn fs_coarse(input: Output) -> @location(0) vec4<f32> {
  let mean = radial(input, 1.0 / clamp(params.ray.z, 1.0, ${LIGHT_SHAFTS_SAMPLE_LIMIT}.0));
  return vec4<f32>(mean.rgb * (mean.a * mean.a), 1.0);
}
`;

const composite = /* wgsl */ `${common}
@group(1) @binding(3) var shafts: texture_2d<f32>;
@fragment fn fs_main(input: Output) -> @location(0) vec4<f32> {
  let scene = textureLoad(source, vec2<i32>(input.position.xy), 0);
  let added = textureSampleLevel(shafts, linearSampler, input.uv, 0.0).rgb * params.color.rgb;
  return vec4<f32>(min(scene.rgb + added, vec3<f32>(65504.0)), scene.a);
}
`;

const depthRead = { key: 'scene-depth', sampleType: 'depth' } as const;
const params = () => ({
  byteSize: LIGHT_SHAFTS_PARAMS_BYTES,
  defaultValue: new Uint8Array(LIGHT_SHAFTS_PARAMS_BYTES),
});

export const LIGHT_SHAFTS_PROGRAMS: readonly RenderFeatureFullscreenProgramDeclaration[] = [
  {
    kind: 'fullscreen-program',
    name: LIGHT_SHAFTS_MASK_ID,
    source: maskSource(false),
    reads: ['scene-color', depthRead],
    params: params(),
  },
  {
    kind: 'fullscreen-program',
    name: LIGHT_SHAFTS_MASK_MSAA_ID,
    source: maskSource(true),
    reads: ['scene-color', depthRead],
    depthSampleCount: 4,
    params: params(),
  },
  {
    kind: 'fullscreen-program',
    name: LIGHT_SHAFTS_BLUR_ID,
    source: blur,
    fragmentEntryPoint: 'fs_fine',
    reads: ['light-shafts-mask'],
    params: params(),
  },
  {
    kind: 'fullscreen-program',
    name: LIGHT_SHAFTS_COMPOSITE_ID,
    source: composite,
    reads: ['scene-color', 'light-shafts'],
    params: params(),
  },
];

/** Cosine between view forward and the sun below which shafts are fully faded. */
const ANGLE_FADE_COSINE = 0.34;
/** NDC distance past the screen edge where an off-screen sun fades out. */
const OFFSCREEN_FADE_NDC = 1;

const at = (values: ArrayLike<number>, index: number) => values[index] ?? 0;

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * Project a directional light (outgoing `direction`, so the sun lies along
 * `-direction`) through a column-major view-projection as a point at
 * infinity. `cameraWorld` is the camera's world matrix; its -Z column is
 * the view forward. Writes `[u, v, fade]` at `out[offset]`: the screen UV
 * (origin top-left) and the view-angle fade times the off-screen fade in
 * [0, 1]. Behind the view, orthographic views (w = 0) and a zero direction
 * write `[0.5, 0.5, 0]`.
 */
export function projectLightShaftSun(
  viewProjection: ArrayLike<number>,
  cameraWorld: ArrayLike<number>,
  direction: ArrayLike<number>,
  out: { [index: number]: number },
  offset = 0,
): void {
  out[offset] = 0.5;
  out[offset + 1] = 0.5;
  out[offset + 2] = 0;
  const length = Math.hypot(at(direction, 0), at(direction, 1), at(direction, 2));
  if (!(length > 0)) return;
  const sx = -at(direction, 0) / length;
  const sy = -at(direction, 1) / length;
  const sz = -at(direction, 2) / length;
  // Column-major view-projection rows applied to a point at infinity.
  const row = (r: number) =>
    at(viewProjection, r) * sx + at(viewProjection, 4 + r) * sy + at(viewProjection, 8 + r) * sz;
  const clipX = row(0);
  const clipY = row(1);
  const clipW = row(3);
  const fx = -at(cameraWorld, 8);
  const fy = -at(cameraWorld, 9);
  const fz = -at(cameraWorld, 10);
  const forward = Math.hypot(fx, fy, fz);
  const cosine = forward > 0 ? (fx * sx + fy * sy + fz * sz) / forward : 0;
  if (!(clipW > 1e-6) || !(cosine > 0)) return;
  const ndcX = clipX / clipW;
  const ndcY = clipY / clipW;
  const outside = Math.max(Math.abs(ndcX), Math.abs(ndcY)) - 1;
  out[offset] = ndcX * 0.5 + 0.5;
  out[offset + 1] = 0.5 - ndcY * 0.5;
  out[offset + 2] =
    smoothstep(0, ANGLE_FADE_COSINE, cosine) * (1 - smoothstep(0, OFFSCREEN_FADE_NDC, outside));
}

export interface LightShaftsFrameInput {
  readonly viewProjection: ArrayLike<number>;
  readonly cameraWorld: ArrayLike<number>;
  readonly lightDirection: ArrayLike<number>;
  /** Directional light intensity; 0 (no sun) fades the shafts out. */
  readonly lightIntensity: number;
  readonly near: number;
  readonly far: number;
  readonly width: number;
  readonly height: number;
  readonly temporalFrameIndex: number;
}

/** Pack the one parameter block shared by the mask, blur and composite programs. */
export function packLightShaftsParams(
  shafts: LightShaftsSnapshot,
  frame: LightShaftsFrameInput,
  out: Float32Array,
): Float32Array {
  projectLightShaftSun(frame.viewProjection, frame.cameraWorld, frame.lightDirection, out, 0);
  if (!(frame.lightIntensity > 0)) out[2] = 0;
  const fade = out[2] ?? 0;
  out[3] = frame.width / Math.max(1, frame.height);
  out[4] = shafts.threshold;
  out[5] = shafts.maxBrightness;
  out[6] = shafts.samples;
  out[7] = frame.temporalFrameIndex % 64;
  for (let channel = 0; channel < 3; channel += 1)
    out[8 + channel] = (shafts.tint[channel] ?? 0) * shafts.intensity * fade;
  out[11] = shafts.falloffRadius;
  out[12] = frame.near;
  out[13] = frame.far;
  out[14] = shafts.occlusionDepthRange;
  out[15] = 0;
  return out;
}
