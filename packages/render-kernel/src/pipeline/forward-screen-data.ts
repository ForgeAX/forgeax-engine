import { hasPositiveLightRadiance } from './math.js';
// Route B Fused Forward Screen Pass (#5368): `forward-screen-data` 2x2 `rgba16float` tiled atlas.
// Pre-opaque pass chain (mutually exclusive with Route A `forward-directional-shadow`):
//   1. `forward-screen-neutral` (1x1 `rgba8unorm`, clear [0, 0, 0, 0]) for inactive slots
//   2. `forward-contact-shadow` (`r8unorm` 1 B/px at (W, H)) fusing `capsuleShadow * traceDirectionalContactShadow`
//      using `capsules` (`rgba32float`) + `capsuleTiles` (`rgba32uint` 16x16 tile table) and infinite Reverse-Z safe depth linearizer
//   3. `forward-screen-compose` (`rgba16float` 2x2 atlas at (2*W, 2*H)):
//      - Tile 0 (0, 0): (0, contact * capsule, 0, ao)
//      - Tile 1 (W, 0): decalColor (premultiplied rgb, coverage a)
//      - Tile 2 (0, H): decalNormal (premultiplied world normal xyz, coverage a)
//      - Tile 3 (W, H): decalRoughness (premultiplied roughness r, coverage a)
// Publishes `forwardScreenData` and `forwardScreenSurface` into `targets.extras` for BasePass `@group(0) @binding(29)`.

import { CAPSULE_SHADOW_WGSL } from '@forgeax/engine-shader';
import type { KernelAssetApi, KernelBindGroupLayoutEntry } from '../contract.js';
import { TEXTURE_FORMAT_RGBA32_FLOAT, TEXTURE_FORMAT_RGBA32_UINT } from '../dynamic-texture.js';
import { type KernelError, ok, type Result } from '../errors.js';
import type {
  KernelGraphTextureHandle,
  KernelPipelineTargets,
  KernelRenderGraphBuilderLike,
} from '../graph/types.js';
import type { BindingSetId, ShaderProgramId, TextureId } from '../handles.js';
import type { CapsuleShadowRouteBProducer } from './features/capsule-shadow-feature.js';
import type { ProjectedDecalChannelHandles } from './features/projected-decal-feature.js';
import { kernelMat4Invert } from './math.js';
import type { KernelStandardCameraInput, KernelStandardPipelineFrame } from './types.js';

const FORWARD_SCREEN_NEUTRAL_LABEL = 'forward-screen-neutral';

export { FORWARD_SCREEN_NEUTRAL_LABEL as FORWARD_SCREEN_NEUTRAL_PASS };

const FORWARD_CONTACT_SHADOW_LABEL = 'forward-contact-shadow';

export { FORWARD_CONTACT_SHADOW_LABEL as FORWARD_CONTACT_SHADOW_PASS };

const FORWARD_SCREEN_COMPOSE_LABEL = 'forward-screen-compose';

export { FORWARD_SCREEN_COMPOSE_LABEL as FORWARD_SCREEN_COMPOSE_PASS };
export const FORWARD_SCREEN_DATA_TARGET = 'forward-screen-data';

const FORWARD_SCREEN_DATA_EXTRA_SLOT = 'forwardScreenData';

export { FORWARD_SCREEN_DATA_EXTRA_SLOT as FORWARD_SCREEN_DATA_EXTRA_KEY };

const FORWARD_SCREEN_SURFACE_EXTRA_SLOT = 'forwardScreenSurface';

export { FORWARD_SCREEN_SURFACE_EXTRA_SLOT as FORWARD_SCREEN_SURFACE_EXTRA_KEY };

export const FORWARD_SCREEN_NEUTRAL_FORMAT: GPUTextureFormat = 'rgba8unorm';
export const FORWARD_CONTACT_SHADOW_FORMAT: GPUTextureFormat = 'r8unorm';
export const FORWARD_SCREEN_DATA_FORMAT: GPUTextureFormat = 'rgba16float';

/** Compact view uniform for `forward-contact-shadow`: 2 mat4 + 2 vec4 = 40 floats = 160 bytes. */
export const FORWARD_CONTACT_VIEW_UBO_FLOATS = 40;
export const FORWARD_CONTACT_VIEW_UBO_BYTES = FORWARD_CONTACT_VIEW_UBO_FLOATS * 4;
/** Per-frame control uniform for `forward-contact-shadow`: vec4<f32> = 16 bytes. */
export const FORWARD_CONTACT_FRAME_UBO_FLOATS = 4;
export const FORWARD_CONTACT_FRAME_UBO_BYTES = FORWARD_CONTACT_FRAME_UBO_FLOATS * 4;
/** `ScreenParameters` uniform for `forward-screen-compose`: 2 vec4<u32> = 32 bytes. */
export const FORWARD_SCREEN_COMPOSE_UBO_WORDS = 8;
export const FORWARD_SCREEN_COMPOSE_UBO_BYTES = FORWARD_SCREEN_COMPOSE_UBO_WORDS * 4;

const GPU_TEX_USAGE_COPY_DST = 0x02;
const GPU_TEX_USAGE_TEXTURE_BINDING = 0x04;
const GPU_TEX_USAGE_COPY_SRC = 0x01;

export interface ForwardScreenDataDemandInput {
  readonly forwardContactShadows?: boolean | undefined;
  readonly forwardCapsuleShadows?: boolean | undefined;
  readonly projectedDecalCount?: number | undefined;
  /** Route A and Route B are mutually exclusive; Route B is inactive when Route A is admitted. */
  readonly routeAAdmitted?: boolean | undefined;
}

/**
 * Authoritative Route B trigger (`forwardScreenDemand` in `9f09ae2490~1`):
 * active when contact shadows, capsule shadows, or projected decals are present
 * and Route A (`forward-directional-shadow`) is not selected.
 */
export function hasForwardScreenDataDemand(input: ForwardScreenDataDemandInput): boolean {
  if (input.routeAAdmitted === true) return false;
  return (
    input.forwardContactShadows === true ||
    input.forwardCapsuleShadows === true ||
    (input.projectedDecalCount ?? 0) > 0
  );
}

/** 2x2 tiled atlas extent for `forward-screen-data` (`(2 * W, 2 * H)`). */
export function computeForwardScreenDataAtlasExtent(
  width: number,
  height: number,
): { readonly width: number; readonly height: number } {
  return {
    width: Math.max(1, width | 0) * 2,
    height: Math.max(1, height | 0) * 2,
  };
}

/**
 * Infinite Reverse-Z safe depth linearizer (`DTL-P0-6`):
 * Perspective uses `near / max(d + (1 - d) * (near / far), 1e-7)` so `far = Infinity`
 * evaluates `near / far = 0` cleanly without `Infinity / Infinity = NaN`.
 */
export function linearizeReverseZDepth(
  deviceZ: number,
  near: number,
  far: number,
  orthographic: boolean,
): number {
  if (orthographic) {
    return far - deviceZ * (far - near);
  }
  const nearOverFar = Number.isFinite(far) && far > 0 ? near / far : 0;
  return near / Math.max(deviceZ + (1 - deviceZ) * nearOverFar, 1e-7);
}

export interface ForwardContactViewUniformInput {
  readonly worldViewProj: ArrayLike<number>;
  readonly inverseViewProj: ArrayLike<number>;
  readonly lightDir: readonly [number, number, number];
  readonly rayLength: number;
  readonly near: number;
  readonly far: number;
  readonly orthographic: boolean;
}

/** Packs the 160-byte `ForwardContactView` uniform (`@group(0) @binding(0)`). */
export function packForwardContactViewUniform(
  outF32: Float32Array,
  input: ForwardContactViewUniformInput,
): void {
  for (let i = 0; i < 16; i++) {
    outF32[i] = input.worldViewProj[i] ?? 0;
    outF32[16 + i] = input.inverseViewProj[i] ?? 0;
  }
  outF32[32] = input.lightDir[0];
  outF32[33] = input.lightDir[1];
  outF32[34] = input.lightDir[2];
  outF32[35] = Math.max(0, input.rayLength);
  outF32[36] = Math.max(1e-4, input.near);
  outF32[37] = Number.isFinite(input.far)
    ? Math.max(input.far, Math.max(1e-4, input.near) + 0.01)
    : 1e20;
  outF32[38] = input.orthographic ? 1 : 0;
  outF32[39] = 0;
}

/**
 * Packs the 16-byte `frame` uniform (`@group(1) @binding(1)`):
 * `[temporalFrameIndex % 64, Number(hasContact), coneHalfAngle, Math.ceil(width / 16)]`.
 */
export function packForwardContactFrameUniform(
  outF32: Float32Array,
  temporalFrameIndex: number,
  hasContact: boolean,
  coneHalfAngle: number,
  width: number,
): void {
  outF32[0] = (((temporalFrameIndex | 0) % 64) + 64) % 64;
  outF32[1] = hasContact ? 1 : 0;
  outF32[2] = Math.max(0, coneHalfAngle);
  outF32[3] = Math.max(1, Math.ceil(Math.max(1, width | 0) / 16));
}

/**
 * Packs the 32-byte `ScreenParameters` uniform (`@group(0) @binding(0)` of `forward-screen-compose`):
 * `size = vec4u(W, H, 0, 0)`, `enabled = vec4u(hasAo, hasContactOrCapsule, hasDecals, 0)`.
 */
export function packForwardScreenComposeParams(
  outU32: Uint32Array,
  width: number,
  height: number,
  hasAo: boolean,
  hasContactOrCapsule: boolean,
  hasDecals: boolean,
): void {
  outU32[0] = Math.max(1, width | 0) >>> 0;
  outU32[1] = Math.max(1, height | 0) >>> 0;
  outU32[2] = 0;
  outU32[3] = 0;
  outU32[4] = hasAo ? 1 : 0;
  outU32[5] = hasContactOrCapsule ? 1 : 0;
  outU32[6] = hasDecals ? 1 : 0;
  outU32[7] = 0;
}

const FULLSCREEN_TRIANGLE_WGSL = /* wgsl */ `
struct FullscreenOutput {
  @builtin(position) position : vec4<f32>,
  @location(0) uv : vec2<f32>,
};

fn fullscreen_triangle(vertex_index : u32) -> FullscreenOutput {
  var x : f32 = -1.0;
  var y : f32 = -1.0;
  if (vertex_index == 1u) { x = 3.0; }
  if (vertex_index == 2u) { y = 3.0; }
  let u : f32 = (x + 1.0) * 0.5;
  let v : f32 = 1.0 - (y + 1.0) * 0.5;
  var out : FullscreenOutput;
  out.position = vec4<f32>(x, y, 0.0, 1.0);
  out.uv = vec2<f32>(u, v);
  return out;
}
`;

const DEPTH_SURFACE_RECONSTRUCT_WGSL = /* wgsl */ `
struct ReconstructedDepthSurface {
  position : vec3<f32>,
  normal : vec3<f32>,
};

fn depthSurfaceCameraFacing(worldViewProj : mat4x4<f32>, orthographic : bool) -> vec3<f32> {
  let perspective = -vec3<f32>(worldViewProj[0].w, worldViewProj[1].w, worldViewProj[2].w);
  let parallel = vec3<f32>(worldViewProj[0].z, worldViewProj[1].z, worldViewProj[2].z);
  return normalize(select(perspective, parallel, orthographic));
}

fn depthSurfacePosition(pixel : vec2<f32>, inverseExtent : vec2<f32>, deviceZ : f32,
    inverseProjection : mat4x4<f32>) -> vec3<f32> {
  let ndc = (pixel + 0.5) * inverseExtent * vec2<f32>(2.0, -2.0) + vec2<f32>(-1.0, 1.0);
  let p = inverseProjection * vec4<f32>(ndc, deviceZ, 1.0);
  return p.xyz / p.w;
}

fn depthSurfaceSlope(source : texture_depth_2d, pixel : vec2<i32>, axis : vec2<i32>,
    extent : vec2<i32>, center : f32) -> f32 {
  let previous = pixel - axis;
  let next = pixel + axis;
  let previousDepth = textureLoad(source, clamp(previous, vec2<i32>(0), extent - 1), 0);
  let nextDepth = textureLoad(source, clamp(next, vec2<i32>(0), extent - 1), 0);
  let previousValid = all(previous >= vec2<i32>(0)) && previousDepth > 0.0;
  let nextValid = all(next < extent) && nextDepth > 0.0;
  let d0 = center - previousDepth;
  let d1 = nextDepth - center;
  return select(
    select(0.0, d1, nextValid), d0,
    previousValid && (!nextValid || abs(d0) <= abs(d1)),
  );
}

fn reconstructDepthSurface(source : texture_depth_2d, pixel : vec2<i32>, deviceZ : f32,
    inverseProjection : mat4x4<f32>, fallbackNormal : vec3<f32>) -> ReconstructedDepthSurface {
  let extent = vec2<i32>(textureDimensions(source));
  let inverseExtent = 1.0 / vec2<f32>(extent);
  let dx = depthSurfaceSlope(source, pixel, vec2<i32>(1, 0), extent, deviceZ);
  let dy = depthSurfaceSlope(source, pixel, vec2<i32>(0, 1), extent, deviceZ);
  let centerPixel = vec2<f32>(pixel);
  let center = depthSurfacePosition(centerPixel, inverseExtent, deviceZ, inverseProjection);
  let right = depthSurfacePosition(centerPixel + vec2<f32>(1.0, 0.0), inverseExtent,
    max(deviceZ + dx, 1e-8), inverseProjection);
  let down = depthSurfacePosition(centerPixel + vec2<f32>(0.0, 1.0), inverseExtent,
    max(deviceZ + dy, 1e-8), inverseProjection);
  let normal = cross(down - center, right - center);
  let length2 = dot(normal, normal);
  return ReconstructedDepthSurface(center,
    select(fallbackNormal, normal * inverseSqrt(max(length2, 1e-20)), length2 > 1e-20));
}
`;

/**
 * Authoritative Route B `forward-contact-shadow` WGSL (`7122a08ab8~1:forward-contact-shadow.wgsl`
 * + `contact-shadow.wgsl` + `capsule-shadow.wgsl`).
 * Writes `r8unorm` (1 B/px) fusing `capsuleShadow * traceDirectionalContactShadow` with a single
 * depth-surface reconstruction and infinite Reverse-Z safe depth linearizer (`DTL-P0-6`).
 */
export const WGSL_FORWARD_CONTACT_SHADOW = /* wgsl */ `
${FULLSCREEN_TRIANGLE_WGSL}
${DEPTH_SURFACE_RECONSTRUCT_WGSL}
${CAPSULE_SHADOW_WGSL}

struct ForwardContactView {
  worldViewProj : mat4x4<f32>,
  inverseViewProj : mat4x4<f32>,
  lightDirRayLen : vec4<f32>, // xyz = directional light dir, w = contact ray length
  temporalProjection : vec4<f32>, // x = near, y = far, z = orthographic, w = unused
};

@group(0) @binding(0) var<uniform> view : ForwardContactView;
@group(1) @binding(0) var sceneDepth : texture_depth_2d;
@group(1) @binding(1) var<uniform> frame : vec4<f32>;
@group(1) @binding(3) var capsules : texture_2d<f32>;
@group(1) @binding(4) var capsuleTiles : texture_2d<u32>;

const CONTACT_SHADOW_MAX_STEPS : f32 = 8.0;

fn contactShadowLinearDepth(value : f32, near : f32, far : f32, orthographic : bool) -> f32 {
  return select(near / max(value + (1.0 - value) * (near / far), 1e-7), far - value * (far - near), orthographic);
}

struct ContactShadowHit {
  pixel : vec2<i32>,
  visibility : f32,
};

fn traceDirectionalContactShadow(
  position : vec3<f32>,
  normal : vec3<f32>,
  originPixel : vec2<i32>,
  temporalPhase : f32,
) -> ContactShadowHit {
  let miss = ContactShadowHit(vec2<i32>(0), 1.0);
  let rayLength = view.lightDirRayLen.w;
  if (rayLength <= 0.0) { return miss; }
  let toLight = normalize(-view.lightDirRayLen.xyz);
  if (dot(normal, toLight) <= 0.0) { return miss; }
  let near = view.temporalProjection.x;
  let far = view.temporalProjection.y;
  let orthographic = view.temporalProjection.z > 0.5;
  let origin = position + normal * (0.001 * abs((view.worldViewProj * vec4<f32>(position, 1.0)).w));
  let clipStart = view.worldViewProj * vec4<f32>(origin, 1.0);
  var clipEnd = view.worldViewProj * vec4<f32>(origin + toLight * rayLength, 1.0);
  let minW = near * 0.5;
  if (!orthographic && clipEnd.w < minW) {
    clipEnd = mix(clipStart, clipEnd, (clipStart.w - minW) / max(clipStart.w - clipEnd.w, 1e-6));
  }
  let dims = vec2<f32>(textureDimensions(sceneDepth));
  let screenStart = clipStart.xy / clipStart.w;
  let screenEnd = clipEnd.xy / clipEnd.w;
  let pixelSpan = length((screenEnd - screenStart) * dims * 0.5);
  if (pixelSpan < 1.5) { return miss; }
  let steps = clamp(ceil(pixelSpan / 4.0), 3.0, CONTACT_SHADOW_MAX_STEPS);
  let noiseCoord = vec2<f32>(originPixel) + 5.588238 * temporalPhase;
  let jitter = fract(52.9829189 * fract(dot(noiseCoord, vec2<f32>(0.06711056, 0.00583715))));
  let startDistance = select(clipStart.w, contactShadowLinearDepth(clipStart.z / clipStart.w, near, far, true), orthographic);
  let endDistance = select(clipEnd.w, contactShadowLinearDepth(clipEnd.z / clipEnd.w, near, far, true), orthographic);
  let thickness = max(abs(endDistance - startDistance) / steps * 2.0, rayLength * 0.25) + startDistance * 0.002;
  for (var i = 0.0; i < steps; i += 1.0) {
    let t = (i + jitter) / steps;
    let clip = mix(clipStart, clipEnd, t);
    let ndc = clip.xyz / clip.w;
    let uv = ndc.xy * vec2<f32>(0.5, -0.5) + vec2<f32>(0.5);
    if (any(uv < vec2<f32>(0.0)) || any(uv >= vec2<f32>(1.0))) { break; }
    let pixel = vec2<i32>(uv * dims);
    if (all(pixel == originPixel)) { continue; }
    let sceneDepthValue = textureLoad(sceneDepth, pixel, 0);
    if (sceneDepthValue <= 0.0) { continue; }
    let sceneDistance = contactShadowLinearDepth(sceneDepthValue, near, far, orthographic);
    let rayDistance = select(clip.w, contactShadowLinearDepth(ndc.z, near, far, true), orthographic);
    let delta = rayDistance - sceneDistance;
    if (delta > 0.0 && delta < thickness) {
      return ContactShadowHit(pixel, t * t);
    }
  }
  return miss;
}

fn capsuleTexel(index : u32) -> vec4<f32> {
  let width = textureDimensions(capsules).x;
  return textureLoad(capsules, vec2<i32>(i32(index % width), i32(index / width)), 0);
}

fn capsuleTileWord(index : u32) -> u32 {
  let width = textureDimensions(capsuleTiles).x;
  let texel = index / 4u;
  return textureLoad(capsuleTiles, vec2<i32>(i32(texel % width), i32(texel / width)), 0)[index % 4u];
}

fn capsuleShadow(position : vec3<f32>, pixel : vec2<i32>) -> f32 {
  if (frame.z <= 0.0) { return 1.0; }
  let tile = vec2<u32>(pixel) / 16u;
  let header = capsuleTileWord(tile.y * u32(frame.w) + tile.x);
  let count = min(header & 63u, 32u);
  let offset = header >> 6u;
  let toLight = normalize(-view.lightDirRayLen.xyz);
  var visibility = 1.0;
  for (var i = 0u; i < count; i++) {
    let index = capsuleTileWord(offset + i) * 2u;
    let start = capsuleTexel(index);
    let end = capsuleTexel(index + 1u);
    visibility *= capsuleVisibility(position, toLight, start.xyz, start.w, end.xyz, end.w, frame.z);
    if (visibility <= 0.001) { break; }
  }
  return visibility;
}

@vertex fn vs_main(@builtin(vertex_index) index : u32) -> FullscreenOutput {
  return fullscreen_triangle(index);
}

@fragment fn fs_main(input : FullscreenOutput) -> @location(0) vec4<f32> {
  let pixel = vec2<i32>(input.position.xy);
  let depth = textureLoad(sceneDepth, pixel, 0);
  if (depth <= 0.0) { return vec4<f32>(1.0); }
  if (frame.y > 0.0) {
    let fallback = depthSurfaceCameraFacing(view.worldViewProj, view.temporalProjection.z > 0.5);
    let surface = reconstructDepthSurface(sceneDepth, pixel, depth, view.inverseViewProj, fallback);
    let contact = traceDirectionalContactShadow(surface.position, surface.normal, pixel, frame.x);
    return vec4<f32>(capsuleShadow(surface.position, pixel) * contact.visibility);
  }
  let position = depthSurfacePosition(vec2<f32>(pixel),
    1.0 / vec2<f32>(textureDimensions(sceneDepth)), depth, view.inverseViewProj);
  return vec4<f32>(capsuleShadow(position, pixel));
}
`;

/**
 * Authoritative Route B `forward-screen-compose` WGSL (`7122a08ab8~1:forward-screen-compose.wgsl`).
 * Packs AO, fused contact*capsule shadow, and premultiplied DBuffer decals into a 2x2 `rgba16float` atlas.
 */
export const WGSL_FORWARD_SCREEN_COMPOSE = /* wgsl */ `
${FULLSCREEN_TRIANGLE_WGSL}

struct ScreenParameters {
  size : vec4<u32>,
  enabled : vec4<u32>,
};

@group(0) @binding(0) var<uniform> params : ScreenParameters;
@group(0) @binding(1) var ambientOcclusion : texture_2d<f32>;
@group(0) @binding(2) var contactVisibility : texture_2d<f32>;
@group(0) @binding(3) var decalColor : texture_2d<f32>;
@group(0) @binding(4) var decalNormal : texture_2d<f32>;
@group(0) @binding(5) var decalRoughness : texture_2d<f32>;

fn bilinear(source : texture_2d<f32>, uv : vec2<f32>) -> vec4<f32> {
  let dimensions = vec2<i32>(textureDimensions(source));
  let coordinate = clamp(uv * vec2<f32>(dimensions) - 0.5, vec2<f32>(0.0), vec2<f32>(dimensions - 1));
  let low = vec2<i32>(floor(coordinate));
  let high = min(low + 1, dimensions - 1);
  let weight = fract(coordinate);
  return mix(
    mix(textureLoad(source, low, 0), textureLoad(source, vec2<i32>(high.x, low.y), 0), weight.x),
    mix(textureLoad(source, vec2<i32>(low.x, high.y), 0), textureLoad(source, high, 0), weight.x),
    weight.y,
  );
}

@vertex fn vs_main(@builtin(vertex_index) index : u32) -> FullscreenOutput {
  return fullscreen_triangle(index);
}

@fragment fn fs_main(input : FullscreenOutput) -> @location(0) vec4<f32> {
  let coordinate = vec2<u32>(input.position.xy);
  let tile = coordinate / params.size.xy;
  let pixel = coordinate % params.size.xy;
  let uv = (vec2<f32>(pixel) + 0.5) / vec2<f32>(params.size.xy);
  let layer = tile.x + tile.y * 2u;
  if (layer == 0u) {
    var ao = 1.0;
    var contact = 1.0;
    if (params.enabled.x != 0u) { ao = bilinear(ambientOcclusion, uv).r; }
    if (params.enabled.y != 0u) { contact = textureLoad(contactVisibility, vec2<i32>(pixel), 0).r; }
    return vec4<f32>(0.0, contact, 0.0, ao);
  }
  if (params.enabled.z == 0u) { return vec4<f32>(0.0); }
  if (layer == 1u) { return textureLoad(decalColor, vec2<i32>(pixel), 0); }
  if (layer == 2u) { return textureLoad(decalNormal, vec2<i32>(pixel), 0); }
  return textureLoad(decalRoughness, vec2<i32>(pixel), 0);
}
`;

/**
 * Authoritative Route B BasePass sampling helpers (`7122a08ab8~1:standard-cluster.wgsl:76-115`)
 * exported for Phase 2 BCD-Core `shared-shaders.ts` integration (`fs_forward_screen`).
 */
export const WGSL_FORWARD_SCREEN_DATA_BASEPASS_HELPERS = /* wgsl */ `
fn standardScreenCoordinate(
  worldPosition : vec3<f32>,
  worldViewProjection : mat4x4<f32>,
  screenSize : vec2<u32>,
  layer : u32,
) -> vec2<u32> {
  let clip = worldViewProjection * vec4<f32>(worldPosition, 1.0);
  let uv = clip.xy / clip.w * vec2<f32>(0.5, -0.5) + vec2<f32>(0.5);
  let pixel = vec2<u32>(clamp(uv * vec2<f32>(screenSize), vec2<f32>(0.0), vec2<f32>(screenSize - 1u)));
  return pixel + vec2<u32>(layer % 2u, layer / 2u) * screenSize;
}

fn sampleStandardScreenData(
  worldPosition : vec3<f32>,
  worldViewProjection : mat4x4<f32>,
  screenSize : vec2<u32>,
  layer : u32,
  data : texture_2d<f32>,
) -> vec4<f32> {
  return textureLoad(data, vec2<i32>(standardScreenCoordinate(worldPosition, worldViewProjection, screenSize, layer)), 0);
}

fn sampleStandardContactShadow(
  worldPosition : vec3<f32>,
  worldViewProjection : mat4x4<f32>,
  screenSize : vec2<u32>,
  data : texture_2d<f32>,
) -> f32 {
  return sampleStandardScreenData(worldPosition, worldViewProjection, screenSize, 0u, data).g;
}

fn sampleStandardScreenAo(
  worldPosition : vec3<f32>,
  worldViewProjection : mat4x4<f32>,
  screenSize : vec2<u32>,
  data : texture_2d<f32>,
) -> f32 {
  return sampleStandardScreenData(worldPosition, worldViewProjection, screenSize, 0u, data).a;
}

struct StandardDecalSurface {
  baseColor : vec3<f32>,
  normalWS : vec3<f32>,
  roughness : f32,
};

fn applyStandardScreenDecals(
  baseColor : vec3<f32>,
  normalWS : vec3<f32>,
  baseRoughness : f32,
  color : vec4<f32>,
  normal : vec4<f32>,
  roughness : vec4<f32>,
) -> StandardDecalSurface {
  var finalNormal = normalWS;
  let normalSum = normal.xyz + normalWS * (1.0 - normal.a);
  if (dot(normalSum, normalSum) > 0.000001) { finalNormal = normalize(normalSum); }
  return StandardDecalSurface(
    color.rgb + baseColor * (1.0 - color.a),
    finalNormal,
    roughness.r + baseRoughness * (1.0 - roughness.a),
  );
}
`;

export interface ForwardScreenDataShaders {
  readonly forwardContact: ShaderProgramId;
  readonly forwardScreenCompose: ShaderProgramId;
  readonly neutralCapsulesTexture: TextureId;
  readonly neutralCapsuleTilesTexture: TextureId;
  readonly atlasFormat: GPUTextureFormat;
  dispose(): void;
}

export interface CreateForwardScreenDataShadersOptions {
  readonly atlasFormat?: GPUTextureFormat | undefined;
}

const CONTACT_GROUP0_LAYOUT: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, buffer: { type: 'uniform' } },
];

const CONTACT_GROUP1_LAYOUT: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, texture: { sampleType: 'depth', viewDimension: '2d' } },
  { binding: 1, buffer: { type: 'uniform' } },
  { binding: 3, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
  { binding: 4, texture: { sampleType: 'uint', viewDimension: '2d' } },
];

const COMPOSE_GROUP0_LAYOUT: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, buffer: { type: 'uniform' } },
  { binding: 1, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
  { binding: 2, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
  { binding: 3, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
  { binding: 4, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
  { binding: 5, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
];

/** Registers Route B `forward-contact-shadow` (`r8unorm`) & `forward-screen-compose` (`rgba16float`) shaders and neutral capsule textures. */
export function createForwardScreenDataShaders(
  assets: KernelAssetApi,
  options: CreateForwardScreenDataShadersOptions = {},
): Result<ForwardScreenDataShaders, KernelError> {
  const atlasFormat: GPUTextureFormat = options.atlasFormat ?? FORWARD_SCREEN_DATA_FORMAT;

  const contactRes = assets.registerShaderProgram({
    code: WGSL_FORWARD_CONTACT_SHADOW,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    bindGroupLayouts: [CONTACT_GROUP0_LAYOUT, CONTACT_GROUP1_LAYOUT],
    colorFormats: [FORWARD_CONTACT_SHADOW_FORMAT],
    label: FORWARD_CONTACT_SHADOW_LABEL,
  });
  if (!contactRes.ok) return contactRes;

  const composeRes = assets.registerShaderProgram({
    code: WGSL_FORWARD_SCREEN_COMPOSE,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    bindGroupLayouts: [COMPOSE_GROUP0_LAYOUT],
    colorFormats: [atlasFormat],
    label: FORWARD_SCREEN_COMPOSE_LABEL,
  });
  if (!composeRes.ok) {
    assets.destroyShaderProgram(contactRes.value);
    return composeRes;
  }

  const neutralCapsRes = assets.createTexture(
    {
      width: 1,
      height: 1,
      format: TEXTURE_FORMAT_RGBA32_FLOAT,
      usage: GPU_TEX_USAGE_COPY_DST | GPU_TEX_USAGE_TEXTURE_BINDING,
      label: 'forward-screen-data.neutral-capsules',
    },
    new Uint8Array(16),
  );
  if (!neutralCapsRes.ok) {
    assets.destroyShaderProgram(contactRes.value);
    assets.destroyShaderProgram(composeRes.value);
    return neutralCapsRes;
  }

  const neutralTilesRes = assets.createTexture(
    {
      width: 1,
      height: 1,
      format: TEXTURE_FORMAT_RGBA32_UINT,
      usage: GPU_TEX_USAGE_COPY_DST | GPU_TEX_USAGE_TEXTURE_BINDING,
      label: 'forward-screen-data.neutral-capsule-tiles',
    },
    new Uint8Array(16),
  );
  if (!neutralTilesRes.ok) {
    assets.destroyShaderProgram(contactRes.value);
    assets.destroyShaderProgram(composeRes.value);
    assets.destroyTexture(neutralCapsRes.value);
    return neutralTilesRes;
  }

  return ok({
    forwardContact: contactRes.value,
    forwardScreenCompose: composeRes.value,
    neutralCapsulesTexture: neutralCapsRes.value,
    neutralCapsuleTilesTexture: neutralTilesRes.value,
    atlasFormat,
    dispose() {
      assets.destroyShaderProgram(contactRes.value);
      assets.destroyShaderProgram(composeRes.value);
      assets.destroyTexture(neutralCapsRes.value);
      assets.destroyTexture(neutralTilesRes.value);
    },
  });
}

export interface ForwardScreenDataInput {
  readonly size: { readonly width: number; readonly height: number };
  readonly depth: KernelGraphTextureHandle;
  readonly depthSampleCount?: 1 | 4 | undefined;
  readonly contact: boolean;
  readonly capsules?: boolean | undefined;
  readonly decals: ProjectedDecalChannelHandles | undefined;
  readonly ao: KernelGraphTextureHandle | undefined;
  readonly shaders: ForwardScreenDataShaders;
  readonly capsuleProducer?: CapsuleShadowRouteBProducer | undefined;
  readonly targets?: KernelPipelineTargets | undefined;
  readonly atlasFormat?: GPUTextureFormat | undefined;
  readonly getTemporalFrameIndex?: ((frame: KernelStandardPipelineFrame) => number) | undefined;
}

export interface ForwardScreenDataResult {
  readonly atlas: KernelGraphTextureHandle;
  readonly neutral: KernelGraphTextureHandle;
  readonly contact: KernelGraphTextureHandle | undefined;
}

function resolveContactLight(frame: KernelStandardPipelineFrame): {
  readonly direction: readonly [number, number, number];
  readonly rayLength: number;
} {
  const lights = frame.lights;
  if (lights !== undefined) {
    for (let i = 0; i < lights.length; i++) {
      const l = lights[i];
      if (l !== undefined && l.kind === 'directional' && hasPositiveLightRadiance(l)) {
        return {
          direction: l.direction ?? [0, -1, 0],
          rayLength: l.contactShadowLength ?? 0,
        };
      }
    }
  }
  return {
    direction: frame.fallbackLightDir ?? [0, -1, 0],
    rayLength: 0,
  };
}

function isCameraOrthographic(camera: KernelStandardCameraInput): boolean {
  if (camera.projection === 'orthographic') return true;
  const proj = camera.proj;
  return proj !== undefined && Math.abs(proj[3] ?? 0) < 1e-6 && Math.abs(proj[11] ?? 0) < 1e-6;
}

function addForwardContactShadowPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  input: ForwardScreenDataInput,
): Result<KernelGraphTextureHandle, KernelError> {
  const { size, shaders } = input;
  const contactRes = builder.createTexture(FORWARD_CONTACT_SHADOW_LABEL, {
    width: size.width,
    height: size.height,
    format: FORWARD_CONTACT_SHADOW_FORMAT,
    usage: GPU_TEX_USAGE_COPY_SRC,
  });
  if (!contactRes.ok) return contactRes;

  const resolvedDepth = input.targets?.resolvedDepth ?? input.targets?.extras?.resolvedDepth;
  const sourceDepth = resolvedDepth ?? input.depth;
  const has1xDepth =
    resolvedDepth !== undefined ||
    input.depthSampleCount === 1 ||
    (input.targets?.sceneDepth !== undefined && sourceDepth !== input.targets.sceneDepth);
  const depthView = builder.view(sourceDepth, { aspect: 'depth-only' });
  const invVpScratch = new Float32Array(16);
  const viewUboF32 = new Float32Array(FORWARD_CONTACT_VIEW_UBO_FLOATS);
  const viewUboBytes = new Uint8Array(viewUboF32.buffer);
  const frameUboF32 = new Float32Array(FORWARD_CONTACT_FRAME_UBO_FLOATS);
  const frameUboBytes = new Uint8Array(frameUboF32.buffer);
  let viewBgId = 0;
  let dataBgId = 0;

  const passRes = builder.addRasterPass(FORWARD_CONTACT_SHADOW_LABEL, {
    reads: [depthView],
    colorAttachments: [
      {
        target: contactRes.value,
        loadOp: 'clear',
        storeOp: 'store',
        clearColor: [1, 1, 1, 1],
      },
    ],
    prepare(frame, res) {
      if (frame.sampleCount === 4 && !has1xDepth) {
        viewBgId = 0;
        dataBgId = 0;
        return;
      }
      if (!kernelMat4Invert(frame.camera.viewProj, invVpScratch)) {
        invVpScratch.fill(0);
        invVpScratch[0] = 1;
        invVpScratch[5] = 1;
        invVpScratch[10] = 1;
        invVpScratch[15] = 1;
      }
      const light = resolveContactLight(frame);
      packForwardContactViewUniform(viewUboF32, {
        worldViewProj: frame.camera.viewProj,
        inverseViewProj: invVpScratch,
        lightDir: light.direction,
        rayLength: input.contact ? light.rayLength : 0,
        near: frame.camera.near ?? 0.1,
        far: frame.camera.far ?? Number.POSITIVE_INFINITY,
        orthographic: isCameraOrthographic(frame.camera),
      });

      let capsulesTex = shaders.neutralCapsulesTexture;
      let tilesTex = shaders.neutralCapsuleTilesTexture;
      let coneHalfAngle = 0;
      if (input.capsules === true && input.capsuleProducer !== undefined) {
        const prepared = input.capsuleProducer.prepareRouteBTextures(
          frame,
          size.width,
          size.height,
        );
        if (prepared.ok) {
          capsulesTex = prepared.value.capsulesTextureId;
          tilesTex = prepared.value.capsuleTilesTextureId;
          coneHalfAngle = prepared.value.coneHalfAngle;
        }
      }
      const temporalFrame = input.getTemporalFrameIndex?.(frame) ?? frame.temporalFrameIndex ?? 0;
      packForwardContactFrameUniform(
        frameUboF32,
        temporalFrame,
        input.contact,
        coneHalfAngle,
        size.width,
      );

      const viewSlice = res.writeUniform(viewUboBytes);
      const b0 = res.beginBindingSet();
      b0.bindUniformSlice(0, viewSlice.offset, viewSlice.length);
      viewBgId = b0.finish();

      const frameSlice = res.writeUniform(frameUboBytes);
      const b1 = res.beginBindingSet();
      res.bindTexture(b1, 0, depthView);
      b1.bindUniformSlice(1, frameSlice.offset, frameSlice.length);
      b1.bindTexture(3, capsulesTex);
      b1.bindTexture(4, tilesTex);
      dataBgId = b1.finish();
    },
    encode(pass) {
      if (viewBgId === 0 || dataBgId === 0) return;
      pass.setShaderPipeline(shaders.forwardContact);
      pass.setBindGroup(0, viewBgId as BindingSetId);
      pass.setBindGroup(1, dataBgId as BindingSetId);
      pass.draw(3);
    },
  });
  return passRes.ok ? ok(contactRes.value) : passRes;
}

/**
 * Installs the authoritative Route B pre-opaque `forward-screen-data` pass chain into `builder`
 * (`forward-screen-neutral` -> optional `forward-contact-shadow` `r8unorm` -> `forward-screen-compose`
 * 2x2 `rgba16float` atlas) and publishes `forwardScreenData` / `forwardScreenSurface` into `targets.extras`.
 */
export function addForwardScreenData(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  input: ForwardScreenDataInput,
): Result<ForwardScreenDataResult, KernelError> {
  const { size, shaders } = input;
  const neutralRes = builder.createTexture(FORWARD_SCREEN_NEUTRAL_LABEL, {
    width: 1,
    height: 1,
    format: FORWARD_SCREEN_NEUTRAL_FORMAT,
  });
  if (!neutralRes.ok) return neutralRes;

  const clearedRes = builder.addRasterPass(FORWARD_SCREEN_NEUTRAL_LABEL, {
    colorAttachments: [
      {
        target: neutralRes.value,
        loadOp: 'clear',
        storeOp: 'store',
        clearColor: [0, 0, 0, 0],
      },
    ],
    encode() {},
  });
  if (!clearedRes.ok) return clearedRes;

  let contactTarget: KernelGraphTextureHandle | undefined;
  if (input.contact || input.capsules) {
    const contactRes = addForwardContactShadowPass(builder, input);
    if (!contactRes.ok) return contactRes;
    contactTarget = contactRes.value;
  }

  const atlasExtent = computeForwardScreenDataAtlasExtent(size.width, size.height);
  const atlasRes = builder.createTexture(FORWARD_SCREEN_DATA_TARGET, {
    width: atlasExtent.width,
    height: atlasExtent.height,
    format: input.atlasFormat ?? shaders.atlasFormat,
    usage: GPU_TEX_USAGE_COPY_SRC,
  });
  if (!atlasRes.ok) return atlasRes;

  const aoTex = input.ao ?? neutralRes.value;
  const contactTex = contactTarget ?? neutralRes.value;
  const decalColorTex = input.decals?.color ?? neutralRes.value;
  const decalNormalTex = input.decals?.normal ?? neutralRes.value;
  const decalRoughTex = input.decals?.roughness ?? neutralRes.value;

  const composeParamsU32 = new Uint32Array(FORWARD_SCREEN_COMPOSE_UBO_WORDS);
  const composeParamsBytes = new Uint8Array(composeParamsU32.buffer);
  packForwardScreenComposeParams(
    composeParamsU32,
    size.width,
    size.height,
    input.ao !== undefined,
    input.contact || input.capsules === true,
    input.decals !== undefined,
  );

  let composeBgId = 0;
  const composeRes = builder.addRasterPass(FORWARD_SCREEN_COMPOSE_LABEL, {
    reads: [aoTex, contactTex, decalColorTex, decalNormalTex, decalRoughTex],
    colorAttachments: [
      {
        target: atlasRes.value,
        loadOp: 'clear',
        storeOp: 'store',
        clearColor: [0, 0, 0, 0],
      },
    ],
    prepare(_frame, res) {
      const slice = res.writeUniform(composeParamsBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, slice.offset, slice.length);
      res.bindTexture(b, 1, aoTex);
      res.bindTexture(b, 2, contactTex);
      res.bindTexture(b, 3, decalColorTex);
      res.bindTexture(b, 4, decalNormalTex);
      res.bindTexture(b, 5, decalRoughTex);
      composeBgId = b.finish();
    },
    encode(pass) {
      pass.drawFullscreen(shaders.forwardScreenCompose, composeBgId as BindingSetId);
    },
  });
  if (!composeRes.ok) return composeRes;

  input.targets?.setExtra?.(FORWARD_SCREEN_DATA_EXTRA_SLOT, atlasRes.value);
  input.targets?.setExtra?.(FORWARD_SCREEN_SURFACE_EXTRA_SLOT, atlasRes.value);

  return ok({
    atlas: atlasRes.value,
    neutral: neutralRes.value,
    contact: contactTarget,
  });
}
