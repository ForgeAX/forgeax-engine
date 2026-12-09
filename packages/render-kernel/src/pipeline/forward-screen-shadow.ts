// Forward screen-space shadow projection: admission, punctual channel packing,
// clip-space proxy bounds, projection shaders, and screen-shadow receiver WGSL.

import { ALPHA_HASH_WGSL, GTAO_SLICE_INTEGRAL_WGSL } from '@forgeax/engine-shader';
import { kernelMat4Invert, kernelMat4Multiply } from './math.js';
import {
  KERNEL_SSAO_COS_SIN_TURNS_WGSL,
  KERNEL_WGSL_LOD_COVERAGE,
  KERNEL_WGSL_SPECULAR_AA,
} from './shaders.js';
import {
  KERNEL_FULLSCREEN_TRIANGLE,
  KERNEL_LIGHT_FUNCTION_FALLBACK_WGSL,
  KERNEL_MATERIAL_CLIP_HELPER,
  KERNEL_SCENE_OBJECT,
  KERNEL_SKIN_INPUTS,
  KERNEL_SKIN_MATRIX,
  KERNEL_STANDARD_VIEW_UNIFORM,
  KERNEL_WGSL_HDR_GUARD,
  KERNEL_WGSL_IBL_ENERGY_COMP,
  KERNEL_WGSL_PERTURB_NORMAL_ARB,
  kernelPbrBindings,
  kernelPbrDirectLighting,
  kernelPbrLighting,
  kernelWgslApplyFog,
  kernelWgslApplyTransparentAerial,
  kernelWgslTransformUv,
} from './shared-shaders.js';
import type { KernelStandardCameraInput, KernelStandardLightInput } from './types.js';

export const FORWARD_DIRECTIONAL_SHADOW_PASS = 'forward-directional-shadow';
export const FORWARD_SHADOW_COLOR_ENTRY = 'fs_forward_sun_shadow';

export interface ForwardProjectedLight {
  readonly slot: number;
  readonly entity?: number | undefined;
  readonly kind: 'point' | 'spot';
  readonly channel: number;
  readonly fade?: number | undefined;
}

export type ForwardShadowAdmission =
  | {
      readonly mode: 'screen';
      readonly format: 'r8unorm' | 'rgba8unorm';
      /** Omitted when the primary directional light owns channel R. */
      readonly directional?: false;
      readonly contact?: true;
      /** Channel A is reserved for AO; shadow projections use RGB. */
      readonly ambientOcclusion?: true;
      readonly viewFade?: true;
      readonly gatherSpot?: true;
      readonly width: number;
      readonly height: number;
      readonly punctual?: {
        readonly point: boolean;
        readonly spot: false | 'uniform' | 'compact';
      };
    }
  | {
      readonly mode: 'raw';
      readonly reason:
        | 'view'
        | 'capability'
        | 'coverage'
        | 'shadow-family'
        | 'forward-direct-output'
        | 'forward-prepass-disabled'
        | 'screen-inputs'
        | 'channel-overflow'
        | 'no-shadow-lights'
        | 'inactive';
    };

export type ForwardShadowInspection =
  | Extract<ForwardShadowAdmission, { mode: 'raw' }>
  | (Extract<ForwardShadowAdmission, { mode: 'screen' }> & {
      readonly projectedLights: number;
      readonly punctual?: NonNullable<
        Extract<ForwardShadowAdmission, { mode: 'screen' }>['punctual']
      > & {
        readonly channelCount: number;
        readonly lights: readonly ForwardProjectedLight[];
      };
    });

export interface ForwardShadowLightPlanItem {
  readonly slot: number;
  readonly entity?: number | undefined;
  readonly kind: 'point' | 'spot';
  readonly channel: number;
  readonly fade: number;
  readonly shadowFilter: number;
  readonly shadowIntensity: number;
  readonly spotSlot: number;
  readonly pointBaseSlot: number;
}

export interface ForwardPunctualPlanResult {
  readonly kind: 'projected';
  readonly lights: readonly ForwardShadowLightPlanItem[];
  readonly channelsBySlot: Uint8Array;
  readonly channelCount: number;
  readonly point: boolean;
  readonly spot: boolean;
  readonly hadShadowedLocal: boolean;
}

export type ForwardPunctualShadowPlan =
  | ForwardPunctualPlanResult
  | { readonly kind: 'raw'; readonly reason: 'channel-overflow' | 'shadow-family' };

export interface ForwardShadowProjectionRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly depth: number;
  readonly volume?: 'front' | 'back' | undefined;
}

interface ClipBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  nearest: number;
  volume?: 'front' | 'back' | undefined;
}

const VIEWPORT_BOUNDS: ClipBounds = { minX: -1, minY: -1, maxX: 1, maxY: 1, nearest: 1 };

function lane(data: ArrayLike<number>, index: number): number {
  return data[index] ?? Number.NaN;
}

function includeClipPoint(bounds: ClipBounds, x: number, y: number, z: number, w: number): void {
  bounds.minX = Math.min(bounds.minX, x / w);
  bounds.minY = Math.min(bounds.minY, y / w);
  bounds.maxX = Math.max(bounds.maxX, x / w);
  bounds.maxY = Math.max(bounds.maxY, y / w);
  bounds.nearest = Math.max(bounds.nearest, z / w);
}

/** Clip the shadow frustum at the camera's reverse-Z near plane (z <= w) before division. */
function includeShadowFrustum(
  cameraFromShadow: Float32Array,
  corners: Float64Array,
  bounds: ClipBounds,
): void {
  for (let i = 0; i < 8; i++) {
    const x = (i & 1) === 0 ? -1 : 1;
    const y = (i & 2) === 0 ? -1 : 1;
    const z = i >> 2;
    for (let row = 0; row < 4; row++) {
      corners[i * 4 + row] =
        lane(cameraFromShadow, row) * x +
        lane(cameraFromShadow, 4 + row) * y +
        lane(cameraFromShadow, 8 + row) * z +
        lane(cameraFromShadow, 12 + row);
    }
  }
  let allInFront = true;
  for (let i = 0; i < 8; i++) {
    const a = i * 4;
    const distance = lane(corners, a + 3) - lane(corners, a + 2);
    allInFront = allInFront && distance > 1e-6 && lane(corners, a + 3) > 1e-6;
    if (distance >= 0 && lane(corners, a + 3) > 0) {
      includeClipPoint(
        bounds,
        lane(corners, a),
        lane(corners, a + 1),
        lane(corners, a + 2),
        lane(corners, a + 3),
      );
    }
    for (const step of [1, 2, 4]) {
      if ((i & step) !== 0) continue;
      const b = (i | step) * 4;
      const other = lane(corners, b + 3) - lane(corners, b + 2);
      if (distance < 0 === other < 0) continue;
      const t = distance / (distance - other);
      const w = lane(corners, a + 3) + (lane(corners, b + 3) - lane(corners, a + 3)) * t;
      if (w > 0) {
        includeClipPoint(
          bounds,
          lane(corners, a) + (lane(corners, b) - lane(corners, a)) * t,
          lane(corners, a + 1) + (lane(corners, b + 1) - lane(corners, a + 1)) * t,
          w,
          w,
        );
      }
    }
  }
  if (allInFront) bounds.volume = 'front';
}

function pointClipBounds(
  position: readonly [number, number, number],
  range: number,
  worldToClip: Float32Array,
): ClipBounds | undefined {
  if (!(range > 0) || !Number.isFinite(range)) return { ...VIEWPORT_BOUNDS };
  const radius = range * 1.0001;
  const center = (row: number) =>
    lane(worldToClip, row) * position[0] +
    lane(worldToClip, row + 4) * position[1] +
    lane(worldToClip, row + 8) * position[2] +
    lane(worldToClip, row + 12);
  const extent = (row: number) =>
    radius *
    Math.hypot(lane(worldToClip, row), lane(worldToClip, row + 4), lane(worldToClip, row + 8));
  const w = center(3);
  const radiusW = extent(3);
  if (w + radiusW <= 0) return undefined;
  const planeOutside = (row: number, sign: number) => {
    const c = w + sign * center(row);
    const e =
      radius *
      Math.hypot(
        lane(worldToClip, 3) + sign * lane(worldToClip, row),
        lane(worldToClip, 7) + sign * lane(worldToClip, row + 4),
        lane(worldToClip, 11) + sign * lane(worldToClip, row + 8),
      );
    return c + e <= 0;
  };
  if (
    planeOutside(0, 1) ||
    planeOutside(0, -1) ||
    planeOutside(1, 1) ||
    planeOutside(1, -1) ||
    planeOutside(2, -1) ||
    center(2) + extent(2) <= 0
  ) {
    return undefined;
  }
  const proxyInsideFar = center(2) > 1.26 * extent(2) + 1e-5;
  if (w - radiusW <= 1e-5) {
    return proxyInsideFar ? { ...VIEWPORT_BOUNDS, volume: 'back' } : { ...VIEWPORT_BOUNDS };
  }
  const denominator = w * w - radiusW * radiusW;
  const axisBounds = (row: number): readonly [number, number] => {
    const numerator = center(row);
    const axisRadius = extent(row);
    const correlation =
      radius *
      radius *
      (lane(worldToClip, row) * lane(worldToClip, 3) +
        lane(worldToClip, row + 4) * lane(worldToClip, 7) +
        lane(worldToClip, row + 8) * lane(worldToClip, 11));
    const midpoint = numerator * w - correlation;
    const separation = Math.sqrt(
      Math.max(
        0,
        midpoint * midpoint - denominator * (numerator * numerator - axisRadius * axisRadius),
      ),
    );
    return [(midpoint - separation) / denominator, (midpoint + separation) / denominator];
  };
  const nearExtent =
    1.26 *
    radius *
    Math.hypot(
      lane(worldToClip, 3) - lane(worldToClip, 2),
      lane(worldToClip, 7) - lane(worldToClip, 6),
      lane(worldToClip, 11) - lane(worldToClip, 10),
    );
  const [minX, maxX] = axisBounds(0);
  const [minY, maxY] = axisBounds(1);
  const [, nearest] = axisBounds(2);
  const volume = w - center(2) > nearExtent + 1e-5 ? 'front' : proxyInsideFar ? 'back' : undefined;
  return { minX, minY, maxX, maxY, nearest, ...(volume === undefined ? {} : { volume }) };
}

function finalizeProjectionRect(
  bounds: ClipBounds | undefined,
  width: number,
  height: number,
): ForwardShadowProjectionRect | undefined {
  if (bounds === undefined) return undefined;
  const x = Math.max(0, Math.floor((bounds.minX * 0.5 + 0.5) * width) - 1);
  const y = Math.max(0, Math.floor((0.5 - bounds.maxY * 0.5) * height) - 1);
  const endX = Math.min(width, Math.ceil((bounds.maxX * 0.5 + 0.5) * width) + 1);
  const endY = Math.min(height, Math.ceil((0.5 - bounds.minY * 0.5) * height) + 1);
  if (!(endX > x && endY > y)) return undefined;
  return {
    x,
    y,
    width: endX - x,
    height: endY - y,
    depth: Math.min(1, Math.max(0, bounds.nearest + 1e-5)),
    volume: bounds.volume,
  };
}

export function computePointShadowBounds(
  position: readonly [number, number, number],
  range: number,
  worldToClip: Float32Array,
  width: number,
  height: number,
): ForwardShadowProjectionRect | undefined {
  return finalizeProjectionRect(pointClipBounds(position, range, worldToClip), width, height);
}

export function computeSpotShadowBounds(
  spotVolumeMat: Float32Array,
  corners: Float64Array,
  width: number,
  height: number,
): ForwardShadowProjectionRect | undefined {
  const bounds: ClipBounds = {
    minX: Number.POSITIVE_INFINITY,
    minY: Number.POSITIVE_INFINITY,
    maxX: Number.NEGATIVE_INFINITY,
    maxY: Number.NEGATIVE_INFINITY,
    nearest: 0,
  };
  includeShadowFrustum(spotVolumeMat, corners, bounds);
  return finalizeProjectionRect(bounds, width, height);
}

function shadowViewFade(radiusPx: number, kind: 'point' | 'spot'): number {
  const resolution = radiusPx * (kind === 'spot' ? 2.54648 : 1.27324);
  if (resolution <= 32) return 0;
  if (resolution >= 64) return 1;
  const first = (1 / 32) ** 0.25;
  return Math.max(0, (((resolution - 32) / 32) ** 0.25 - first) / (1 - first));
}

function computeLightViewFade(
  light: KernelStandardLightInput,
  camera: KernelStandardCameraInput,
  width: number,
  height: number,
): number {
  const range = light.range ?? 10;
  if (!Number.isFinite(range) || range <= 0) return 1;
  const proj = camera.proj;
  const screenScale =
    proj !== undefined
      ? 0.5 * Math.max(width * Math.abs(proj[0] ?? 0), height * Math.abs(proj[5] ?? 0))
      : 0.5 * height * 1.732;
  const pos = light.position ?? [0, 0, 0];
  const camPos = camera.position;
  const x = pos[0] - camPos[0];
  const y = pos[1] - camPos[1];
  const z = pos[2] - camPos[2];
  if (light.kind === 'point') {
    return shadowViewFade((screenScale * range) / Math.max(1, Math.hypot(x, y, z)), 'point');
  }
  const dir = light.direction ?? [0, -1, 0];
  const dLen = Math.max(Math.hypot(dir[0], dir[1], dir[2]), 1e-6);
  const cosOuter = Math.max(0, Math.min(1, light.outerConeCos ?? Math.cos(Math.PI / 4)));
  const alongCone = (range * cosOuter) / dLen;
  const distance = Math.hypot(
    x + dir[0] * alongCone,
    y + dir[1] * alongCone,
    z + dir[2] * alongCone,
  );
  const radius = range * Math.sqrt(Math.max(0, 1 - cosOuter * cosOuter));
  return shadowViewFade((screenScale * radius) / Math.max(1, distance), 'spot');
}

export function isCameraReflected(camera: KernelStandardCameraInput): boolean {
  const v = camera.view;
  if (v === undefined || v.length < 16) return false;
  const a00 = v[0] ?? 1;
  const a01 = v[1] ?? 0;
  const a02 = v[2] ?? 0;
  const a10 = v[4] ?? 0;
  const a11 = v[5] ?? 1;
  const a12 = v[6] ?? 0;
  const a20 = v[8] ?? 0;
  const a21 = v[9] ?? 0;
  const a22 = v[10] ?? 1;
  const det =
    a00 * (a11 * a22 - a12 * a21) - a01 * (a10 * a22 - a12 * a20) + a02 * (a10 * a21 - a11 * a20);
  return det < 0;
}

interface PlanCandidate {
  readonly slot: number;
  readonly entity?: number | undefined;
  readonly kind: 'point' | 'spot';
  readonly position: readonly [number, number, number];
  readonly radius: number;
  readonly fade: number;
  readonly shadowFilter: number;
  readonly shadowIntensity: number;
  readonly spotSlot: number;
  readonly pointBaseSlot: number;
}

function disjointPunctualRanges(a: PlanCandidate, b: PlanCandidate): boolean {
  const dx = Math.fround(a.position[0]) - Math.fround(b.position[0]);
  const dy = Math.fround(a.position[1]) - Math.fround(b.position[1]);
  const dz = Math.fround(a.position[2]) - Math.fround(b.position[2]);
  return Math.hypot(dx, dy, dz) > a.radius + b.radius;
}

export function planForwardPunctualShadows(params: {
  readonly lights: readonly KernelStandardLightInput[];
  readonly camera: KernelStandardCameraInput;
  readonly width: number;
  readonly height: number;
  readonly directional: boolean;
  readonly ambientOcclusion: boolean;
  readonly viewFade: boolean;
  readonly spotShadowSlots: readonly { readonly lightIndex: number; readonly slot: number }[];
  readonly spotVps: readonly Float32Array[];
  readonly pointShadows: readonly { readonly lightIndex: number; readonly baseSlot: number }[];
  readonly lightEntities?: readonly (number | undefined)[] | undefined;
}): ForwardPunctualShadowPlan {
  const { lights, camera, width, height, directional, ambientOcclusion, viewFade } = params;
  const spotSlotByLight = new Map<number, number>();
  for (const s of params.spotShadowSlots) spotSlotByLight.set(s.lightIndex, s.slot);
  const pointBaseByLight = new Map<number, number>();
  for (const p of params.pointShadows) pointBaseByLight.set(p.lightIndex, p.baseSlot);

  const worldToClip = camera.viewProj;
  const corners = new Float64Array(32);
  const shadowToWorld = new Float32Array(16);
  const spotVolume = new Float32Array(16);

  let hadShadowedLocal = false;
  const candidates: PlanCandidate[] = [];

  for (let slot = 0; slot < lights.length; slot++) {
    const light = lights[slot];
    if (light === undefined || light.castShadow !== true || !(light.intensity > 0)) continue;
    if (light.kind !== 'point' && light.kind !== 'spot') continue;
    hadShadowedLocal = true;
    const shadowIntensity = light.shadowIntensity ?? 1;
    if (shadowIntensity <= 0) continue;

    const position = light.position ?? [0, 0, 0];
    const range = light.range ?? 10;
    const spotSlot = light.kind === 'spot' ? (spotSlotByLight.get(slot) ?? -1) : -1;
    const pointBaseSlot = light.kind === 'point' ? (pointBaseByLight.get(slot) ?? -1) : -1;

    if (light.kind === 'point') {
      if (computePointShadowBounds(position, range, worldToClip, width, height) === undefined) {
        continue;
      }
      if (pointBaseSlot < 0) return { kind: 'raw', reason: 'channel-overflow' };
    } else {
      if (spotSlot < 0) {
        if (computePointShadowBounds(position, range, worldToClip, width, height) === undefined) {
          continue;
        }
        return { kind: 'raw', reason: 'channel-overflow' };
      }
      const svp = params.spotVps[spotSlot];
      if (svp !== undefined && kernelMat4Invert(svp, shadowToWorld)) {
        kernelMat4Multiply(worldToClip, shadowToWorld, spotVolume);
        if (computeSpotShadowBounds(spotVolume, corners, width, height) === undefined) continue;
      } else {
        if (computePointShadowBounds(position, range, worldToClip, width, height) === undefined) {
          continue;
        }
      }
    }

    const fade = viewFade ? computeLightViewFade(light, camera, width, height) : 1;
    if (viewFade && fade * shadowIntensity <= 1 / 256) continue;

    const invRangeSq = range > 0 && Number.isFinite(range) ? Math.fround(1 / (range * range)) : 0;
    const radius =
      invRangeSq > 0 && Number.isFinite(invRangeSq)
        ? Math.sqrt(1 / invRangeSq) * 1.0001
        : Number.POSITIVE_INFINITY;
    candidates.push({
      slot,
      entity: params.lightEntities?.[slot],
      kind: light.kind,
      position,
      radius,
      fade,
      shadowFilter: light.shadowFilter ?? 6,
      shadowIntensity,
      spotSlot,
      pointBaseSlot,
    });
  }

  if (candidates.length === 0) {
    return {
      kind: 'projected',
      lights: [],
      channelsBySlot: new Uint8Array(lights.length),
      channelCount: 0,
      point: false,
      spot: false,
      hadShadowedLocal,
    };
  }

  candidates.sort(
    (a, b) => Number(a.entity ?? a.slot) - Number(b.entity ?? b.slot) || a.slot - b.slot,
  );
  const maxChannels = 4 - (directional ? 1 : 0) - (ambientOcclusion ? 1 : 0);
  const buckets: PlanCandidate[][] = Array.from({ length: Math.max(0, maxChannels) }, () => []);
  const channelsBySlot = new Uint8Array(lights.length);
  const planned: ForwardShadowLightPlanItem[] = [];

  for (const candidate of candidates) {
    const bucketIndex = buckets.findIndex((bucket) =>
      bucket.every((other) => disjointPunctualRanges(candidate, other)),
    );
    const bucket = buckets[bucketIndex];
    if (bucket === undefined) return { kind: 'raw', reason: 'channel-overflow' };
    bucket.push(candidate);
    const channel = bucketIndex + (directional ? 1 : 0);
    channelsBySlot[candidate.slot] = channel + 1;
    planned.push({
      slot: candidate.slot,
      entity: candidate.entity,
      kind: candidate.kind,
      channel,
      fade: candidate.fade,
      shadowFilter: candidate.shadowFilter,
      shadowIntensity: candidate.shadowIntensity,
      spotSlot: candidate.spotSlot,
      pointBaseSlot: candidate.pointBaseSlot,
    });
  }

  return {
    kind: 'projected',
    lights: planned,
    channelsBySlot,
    channelCount: buckets.filter((b) => b.length > 0).length,
    point: planned.some((l) => l.kind === 'point'),
    spot: planned.some((l) => l.kind === 'spot'),
    hadShadowedLocal,
  };
}

export interface ForwardScreenShadowConfig {
  readonly enabled: boolean;
  readonly format: 'r8unorm' | 'rgba8unorm';
  readonly directional: boolean;
  readonly contact: boolean;
  readonly ambientOcclusion: boolean;
  readonly aoRadius: number;
  readonly aoBias: number;
  readonly aoIntensity: number;
  readonly aoStrength: number;
  readonly gatherSpot: boolean;
  readonly viewFade: boolean;
  readonly pointShadowsPublished: boolean;
  readonly neutral: boolean;
  readonly spotMode: false | 'uniform' | 'compact';
  readonly plan: ForwardPunctualPlanResult;
}

// ---------------------------------------------------------------------------
// Forward shadow projection uniform layout (std140, 16-byte aligned)
// ---------------------------------------------------------------------------
// 0..15:   inv_view_proj (mat4x4<f32>)
// 16..31:  view_mat (mat4x4<f32>)
// 32..47:  inv_proj (mat4x4<f32>)
// 48..111: spot_volume[4] (array<mat4x4<f32>, 4>)
// 112..115: effects: vec4<f32> (x=dirMapped, y=contact, z=aoSamples, w=aoEnabled)
// 116..119: ao_params: vec4<f32> (x=radius, y=thickness, z=intensity, w=bias)
// 120..123: cs_light_dir_len: vec4<f32> (xyz=toward-light, w=contactShadowLength)
// 124..127: cs_proj_meta: vec4<f32> (x=near, y=far, z=isOrtho, w=dirShadowIntensity)
// 128..131: spot_fade: vec4<f32> (fade * shadowIntensity per spot slot 0..3)
// 132..135: point_fade: vec4<f32> (fade per point shadow index 0..3)
// 136..139: viewport: vec4<f32> (w, h, 1/w, 1/h)
export const FORWARD_SHADOW_PROJ_UBO_FLOATS = 140;
export const FORWARD_SHADOW_PROJ_UBO_BYTES = FORWARD_SHADOW_PROJ_UBO_FLOATS * 4;

// Receiver skylight/screen-shadow uniform at @group(0) @binding(35)
// 0..3:   flags: vec4<f32> (x=dirMapped, y=aoActive, z=aoStrength, w=0)
// 4..19:  channels: array<vec4<u32>, 4> (64 bytes -> 64 lights, 1 byte/light: 0=none, 1..4=RGBA)
export const FORWARD_SCREEN_SKYLIGHT_UBO_FLOATS = 20;
export const FORWARD_SCREEN_SKYLIGHT_UBO_BYTES = FORWARD_SCREEN_SKYLIGHT_UBO_FLOATS * 4;

export function packForwardScreenSkylightUbo(
  outF32: Float32Array,
  outU32: Uint32Array,
  cfg: ForwardScreenShadowConfig,
): void {
  outF32.fill(0);
  outF32[0] = cfg.directional ? 1 : 0;
  outF32[1] = cfg.ambientOcclusion ? 1 : 0;
  outF32[2] = cfg.ambientOcclusion ? cfg.aoStrength : 0;
  outF32[3] = 0;
  const channels = cfg.plan.channelsBySlot;
  const maxLights = Math.min(channels.length, 64);
  for (let i = 0; i < maxLights; i++) {
    const ch = (channels[i] ?? 0) & 0xff;
    if (ch === 0) continue;
    const wordIdx = 4 + (i >> 2);
    const shift = (i & 3) * 8;
    outU32[wordIdx] = ((outU32[wordIdx] ?? 0) | (ch << shift)) >>> 0;
  }
}

// ---------------------------------------------------------------------------
// WGSL: Position-only Depth Prepass (ZERO textureView bindings!)
// ---------------------------------------------------------------------------
export const WGSL_FORWARD_DEPTH_POSITION_ONLY = /* wgsl */ `
${KERNEL_STANDARD_VIEW_UNIFORM}

${KERNEL_SCENE_OBJECT}

@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

@vertex
fn vs_position_only(
  @location(0) pos: vec3<f32>,
  @builtin(instance_index) inst: u32,
) -> @invariant @builtin(position) vec4<f32> {
  let obj_idx = s_instance_rows[inst];
  let obj = s_objects[obj_idx];
  let wp = obj.world * vec4<f32>(pos, 1.0);
  return u_view.view_proj * wp;
}
`;

// ---------------------------------------------------------------------------
// WGSL: Alpha-Masked Depth Prepass (queue 2450 static / queue 2490 skinned)
// ---------------------------------------------------------------------------
function buildForwardDepthPrepassMaskedWgsl(skinned: boolean): string {
  const matExpr = skinned ? 'skin_mat' : 'obj.world';
  return /* wgsl */ `
${KERNEL_STANDARD_VIEW_UNIFORM}
${kernelPbrBindings(skinned)}
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

struct DepthMaskVsOut {
  @invariant @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) world_pos: vec3<f32>,
  @location(2) tint_a: f32,
  @location(3) local_pos: vec3<f32>,
  @location(4) @interpolate(flat) lod_fade: f32,
};

${kernelWgslTransformUv('u_mat', 'transform_mat_uv')}
${KERNEL_MATERIAL_CLIP_HELPER}
${ALPHA_HASH_WGSL}
${KERNEL_WGSL_LOD_COVERAGE}

@vertex
fn vs_depth_masked(
  @location(0) pos: vec3<f32>,
  @location(2) uv: vec2<f32>,${skinned ? KERNEL_SKIN_INPUTS : ''}
  @builtin(instance_index) inst: u32,
) -> DepthMaskVsOut {
  let obj_idx = s_instance_rows[inst];
  let obj = s_objects[obj_idx];${skinned ? KERNEL_SKIN_MATRIX : ''}
  let wp = ${matExpr} * vec4<f32>(pos, 1.0);
  var out: DepthMaskVsOut;
  out.pos = u_view.view_proj * wp;
  out.uv = uv;
  out.world_pos = wp.xyz;
  out.local_pos = pos;
  let has_tint = dot(obj.params0, obj.params0) > 1e-6;
  out.tint_a = select(1.0, obj.params0.a, has_tint);
  out.lod_fade = obj.params1.x;
  return out;
}

@fragment
fn fs_depth_masked(in: DepthMaskVsOut) {
  let mat_uv = transform_mat_uv(in.uv);
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), (mat_flags & 16u) != 0u);
  let tex = textureSample(t_albedo, s_albedo, sample_uv);
  let occ_tex_raw = textureSample(t_occlusion, s_albedo, mat_uv);
  let alpha_ch = (mat_flags >> 16u) & 3u;
  let ind_alpha = select(
    select(occ_tex_raw.r, occ_tex_raw.g, alpha_ch == 1u),
    select(occ_tex_raw.b, occ_tex_raw.a, alpha_ch == 3u),
    alpha_ch >= 2u,
  );
  let eff_tex_a = select(tex.a, tex.a * ind_alpha, (mat_flags & 32768u) != 0u);
  let alpha = clamp(eff_tex_a * u_mat.albedo.a * in.tint_a, 0.0, 1.0);
  let _ah_temporal = select(0.0, 1.0, (u_view.view_flags.x & 512u) != 0u);
  let _ah_rot = fract(f32(u_view.view_flags.x >> 16u) * 0.61803398875);
  alphaHashTemporalSample = vec4<f32>(in.pos.xy, _ah_rot, _ah_temporal);
  let _ah_deriv = max(length(dpdx(in.local_pos)), length(dpdy(in.local_pos)));
  let alpha_hash_t = alphaHashThreshold(in.local_pos, _ah_deriv);
  applyLodCoverage(in.pos.xy, in.lod_fade);
  if ((mat_flags & 2u) != 0u && alpha <= u_mat.pbr_params.z) {
    discard;
  }
  if ((mat_flags & 256u) != 0u && alpha < alpha_hash_t) {
    discard;
  }
  let has_cp0 = dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0;
  let has_cp1 = dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0;
  if (has_cp0 || has_cp1) {
    let c0 = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0;
    let c1 = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w < 0.0;
    let cam_clipped = select(
      select(c0 || c1, c0 && c1, u_view.clip_meta.x > 0.5),
      select(c1, c0, has_cp0),
      !(has_cp0 && has_cp1),
    );
    if (cam_clipped) {
      discard;
    }
  }
  if (clippedByMaterialPlanes(in.world_pos, false)) {
    discard;
  }
}
`;
}

export const WGSL_FORWARD_DEPTH_PREPASS_MASKED = buildForwardDepthPrepassMaskedWgsl(false);
export const WGSL_FORWARD_DEPTH_PREPASS_MASKED_SKINNED = buildForwardDepthPrepassMaskedWgsl(true);

// ---------------------------------------------------------------------------
// WGSL: Screen-Space Forward Shadow Projection (Directional, Contact, AO, Point, Spot)
// ---------------------------------------------------------------------------
const PROJ_PBR_FULL_LIB = kernelPbrLighting('textureSampleCompareLevel').replace(
  KERNEL_LIGHT_FUNCTION_FALLBACK_WGSL,
  '',
);
const PROJ_PBR_BRDF_INDEX = PROJ_PBR_FULL_LIB.indexOf('fn d_ggx(');
const PROJ_PBR_SHADOW_ONLY_LIB =
  PROJ_PBR_BRDF_INDEX >= 0 ? PROJ_PBR_FULL_LIB.slice(0, PROJ_PBR_BRDF_INDEX) : PROJ_PBR_FULL_LIB;
const PROJ_PBR_BRDF_ONLY_LIB =
  PROJ_PBR_BRDF_INDEX >= 0 ? PROJ_PBR_FULL_LIB.slice(PROJ_PBR_BRDF_INDEX) : '';

export const WGSL_FORWARD_SHADOW_PROJECTION = /* wgsl */ `
const PI: f32 = 3.14159265359;

${KERNEL_STANDARD_VIEW_UNIFORM}

struct SceneLightGpu {
  position_range: vec4<f32>,
  direction_intensity: vec4<f32>,
  color_outer_cos: vec4<f32>,
  flags_meta: vec4<u32>,
  extra: vec4<f32>,
  source_ext: vec4<f32>,
};

struct ForwardShadowProjectUniform {
  inv_view_proj: mat4x4<f32>,
  view_mat: mat4x4<f32>,
  inv_proj: mat4x4<f32>,
  spot_volume: array<mat4x4<f32>, 4>,
  effects: vec4<f32>,
  ao_params: vec4<f32>,
  cs_light_dir_len: vec4<f32>,
  cs_proj_meta: vec4<f32>,
  spot_fade: vec4<f32>,
  point_fade: vec4<f32>,
  viewport: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(0) @binding(1) var<storage, read> s_lights: array<SceneLightGpu>;
@group(0) @binding(2) var s_shadow: sampler_comparison;
@group(0) @binding(3) var t_shadow: texture_depth_2d;
@group(0) @binding(4) var<uniform> u_proj: ForwardShadowProjectUniform;
@group(0) @binding(5) var s_depth_nonfilter: sampler;

@group(1) @binding(0) var t_scene_depth: texture_depth_2d;

${KERNEL_FULLSCREEN_TRIANGLE}
${PROJ_PBR_SHADOW_ONLY_LIB}
${GTAO_SLICE_INTEGRAL_WGSL}
${KERNEL_SSAO_COS_SIN_TURNS_WGSL}

fn proj_world_pos(px: vec2<i32>, dims: vec2<f32>, depth: f32) -> vec3<f32> {
  let uv = (vec2<f32>(px) + vec2<f32>(0.5)) / dims;
  let ndc = vec4<f32>(uv.x * 2.0 - 1.0, (1.0 - uv.y) * 2.0 - 1.0, depth, 1.0);
  let wp = u_proj.inv_view_proj * ndc;
  return wp.xyz / max(abs(wp.w), 1e-6) * select(-1.0, 1.0, wp.w >= 0.0);
}

fn proj_reconstruct_normal(px: vec2<i32>, idims: vec2<i32>, dims: vec2<f32>, d_c: f32, p_c: vec3<f32>) -> vec3<f32> {
  let p_l = clamp(px + vec2<i32>(-1, 0), vec2<i32>(0), idims - vec2<i32>(1));
  let p_r = clamp(px + vec2<i32>(1, 0), vec2<i32>(0), idims - vec2<i32>(1));
  let p_u = clamp(px + vec2<i32>(0, -1), vec2<i32>(0), idims - vec2<i32>(1));
  let p_d = clamp(px + vec2<i32>(0, 1), vec2<i32>(0), idims - vec2<i32>(1));
  let dl = textureLoad(t_scene_depth, p_l, 0);
  let dr = textureLoad(t_scene_depth, p_r, 0);
  let du = textureLoad(t_scene_depth, p_u, 0);
  let dd = textureLoad(t_scene_depth, p_d, 0);
  let valid_l = dl > 0.0 && px.x > 0;
  let valid_r = dr > 0.0 && px.x + 1 < idims.x;
  let valid_u = du > 0.0 && px.y > 0;
  let valid_d = dd > 0.0 && px.y + 1 < idims.y;
  let use_r = valid_r && (!valid_l || abs(dr - d_c) < abs(dl - d_c));
  let use_d = valid_d && (!valid_u || abs(dd - d_c) < abs(du - d_c));
  let dx = select(p_c - proj_world_pos(p_l, dims, dl), proj_world_pos(p_r, dims, dr) - p_c, use_r);
  let dy = select(p_c - proj_world_pos(p_u, dims, du), proj_world_pos(p_d, dims, dd) - p_c, use_d);
  let dx2 = dot(dx, dx);
  let dy2 = dot(dy, dy);
  if (dx2 <= 1e-24 || dy2 <= 1e-24) {
    let to_cam = u_view.camera_pos_exposure.xyz - p_c;
    let tc_len = length(to_cam);
    return select(vec3<f32>(0.0, 0.0, 1.0), to_cam / tc_len, tc_len > 1e-6);
  }
  let n_raw = cross(dy * inverseSqrt(dy2), dx * inverseSqrt(dx2));
  let n_len = length(n_raw);
  if (n_len <= 1e-6) {
    let to_cam = u_view.camera_pos_exposure.xyz - p_c;
    let tc_len = length(to_cam);
    return select(vec3<f32>(0.0, 0.0, 1.0), to_cam / tc_len, tc_len > 1e-6);
  }
  let n = n_raw / n_len;
  let to_cam = u_view.camera_pos_exposure.xyz - p_c;
  return select(n, -n, dot(n, to_cam) < 0.0);
}

fn proj_linear_depth(d: f32, near: f32, far: f32, is_ortho: bool) -> f32 {
  if (is_ortho) {
    return near + (1.0 - d) * (far - near);
  }
  return (near * far) / max(near + d * (far - near), 1e-6);
}

fn proj_contact_shadow(origin_px: vec2<i32>, idims: vec2<i32>, dims: vec2<f32>, d_c: f32, pos_c: vec3<f32>, n: vec3<f32>) -> f32 {
  let near = max(u_proj.cs_proj_meta.x, 1e-4);
  let far = max(u_proj.cs_proj_meta.y, near + 0.1);
  let is_ortho = u_proj.cs_proj_meta.z > 0.5;
  let to_light = normalize(u_proj.cs_light_dir_len.xyz);
  if (dot(n, to_light) <= 0.001) {
    return 1.0;
  }
  let ray_len = u_proj.cs_light_dir_len.w;
  if (ray_len <= 0.0) { return 1.0; }
  let start_clip_raw = u_view.view_proj * vec4<f32>(pos_c, 1.0);
  let start_dist_raw = select(abs(start_clip_raw.w), proj_linear_depth(d_c, near, far, true), is_ortho);
  let origin = pos_c + n * (0.002 * start_dist_raw);
  let clip_start = u_view.view_proj * vec4<f32>(origin, 1.0);
  var clip_end = u_view.view_proj * vec4<f32>(origin + to_light * ray_len, 1.0);
  let min_w = near * 0.5;
  if (!is_ortho && clip_end.w < min_w) {
    clip_end = mix(clip_start, clip_end, (clip_start.w - min_w) / max(clip_start.w - clip_end.w, 1e-6));
  }
  let screen_start = clip_start.xy / max(clip_start.w, 1e-6);
  let screen_end = clip_end.xy / max(clip_end.w, 1e-6);
  let pixel_span = length((screen_end - screen_start) * dims * 0.5);
  if (pixel_span < 1.5) {
    return 1.0;
  }
  let steps = clamp(ceil(pixel_span / 3.0), 4.0, 10.0);
  let jitter = fract(52.9829189 * fract(dot(vec2<f32>(origin_px), vec2<f32>(0.06711056, 0.00583715))));
  let start_dist = select(clip_start.w, proj_linear_depth(clip_start.z / clip_start.w, near, far, true), is_ortho);
  let end_dist = select(clip_end.w, proj_linear_depth(clip_end.z / clip_end.w, near, far, true), is_ortho);
  let thickness = max(abs(end_dist - start_dist) / steps * 2.0, ray_len * 0.25) + start_dist * 0.002;
  let min_delta = start_dist * 0.0008;
  for (var i = 0.0; i < steps; i = i + 1.0) {
    let t = (i + 0.25 + 0.5 * jitter) / steps;
    let clip = mix(clip_start, clip_end, t);
    let ndc = clip.xyz / max(clip.w, 1e-6);
    let uv = ndc.xy * vec2<f32>(0.5, -0.5) + vec2<f32>(0.5);
    if (uv.x < 0.0 || uv.x >= 1.0 || uv.y < 0.0 || uv.y >= 1.0) {
      break;
    }
    let px = clamp(vec2<i32>(uv * dims), vec2<i32>(0), idims - vec2<i32>(1));
    if (all(px == origin_px)) {
      continue;
    }
    let scene_d = textureLoad(t_scene_depth, px, 0);
    if (scene_d <= 0.0) {
      continue;
    }
    let ray_dist = select(clip.w, proj_linear_depth(ndc.z, near, far, true), is_ortho);
    let scene_dist = proj_linear_depth(scene_d, near, far, is_ortho);
    let diff = ray_dist - scene_dist;
    if (diff > min_delta && diff < thickness) {
      return 0.0;
    }
  }
  return 1.0;
}

fn proj_reconstruct_view_pos(uv: vec2<f32>, depth: f32) -> vec3<f32> {
  let ndc = vec4<f32>(uv.x * 2.0 - 1.0, (1.0 - uv.y) * 2.0 - 1.0, depth, 1.0);
  let vp = u_proj.inv_proj * ndc;
  return vp.xyz / max(abs(vp.w), 1e-6) * select(-1.0, 1.0, vp.w >= 0.0);
}

fn proj_inline_ao(px: vec2<i32>, dims: vec2<i32>, d0: f32) -> f32 {
  let dims_f = max(vec2<f32>(dims), vec2<f32>(1.0));
  let inv_dims = vec2<f32>(1.0) / dims_f;
  let uv0 = (vec2<f32>(px) + vec2<f32>(0.5)) * inv_dims;
  let is_persp = u_proj.cs_proj_meta.z < 0.5;
  let p0 = proj_reconstruct_view_pos(uv0, d0);
  let radius = max(0.05, u_proj.ao_params.x);
  let view_z = max(abs(p0.z), 0.2);
  let world_height = max(2.0 * abs(u_proj.inv_proj[1][1]) * select(1.0, view_z, is_persp), 1e-4);
  let raw_screen_rad_px = (radius * dims_f.y) / world_height;
  if (raw_screen_rad_px < 1.0) {
    return 1.0;
  }
  let screen_rad_px = min(raw_screen_rad_px, max(dims_f.y * 0.08, 1.0));
  let du = inv_dims.x;
  let dv = inv_dims.y;
  let c_r = clamp(px + vec2<i32>(1, 0), vec2<i32>(0), dims - vec2<i32>(1));
  let c_l = clamp(px - vec2<i32>(1, 0), vec2<i32>(0), dims - vec2<i32>(1));
  let c_d = clamp(px + vec2<i32>(0, 1), vec2<i32>(0), dims - vec2<i32>(1));
  let c_u = clamp(px - vec2<i32>(0, 1), vec2<i32>(0), dims - vec2<i32>(1));
  let p_r = proj_reconstruct_view_pos(uv0 + vec2<f32>(du, 0.0), textureLoad(t_scene_depth, c_r, 0));
  let p_l = proj_reconstruct_view_pos(uv0 - vec2<f32>(du, 0.0), textureLoad(t_scene_depth, c_l, 0));
  let p_d = proj_reconstruct_view_pos(uv0 + vec2<f32>(0.0, dv), textureLoad(t_scene_depth, c_d, 0));
  let p_u = proj_reconstruct_view_pos(uv0 - vec2<f32>(0.0, dv), textureLoad(t_scene_depth, c_u, 0));
  let dx = select(p0 - p_l, p_r - p0, abs(p_r.z - p0.z) < abs(p_l.z - p0.z));
  let dy = select(p0 - p_u, p_d - p0, abs(p_d.z - p0.z) < abs(p_u.z - p0.z));
  let raw_n = cross(dy, dx);
  let n_len = length(raw_n);
  if (n_len < 1e-6) {
    return 1.0;
  }
  let n = raw_n / n_len;

  let thickness = max(0.05, select(1.5, u_proj.ao_params.y, u_proj.ao_params.y > 0.0));
  let intensity = clamp(u_proj.ao_params.z, 0.0, 2.0);
  let bias = max(0.005, u_proj.ao_params.w);
  let sample_count = clamp(i32(u_proj.effects.z + 0.5), 4, 16);
  let noise = fract(52.9829189 * fract(dot(vec2<f32>(px) + 0.5, vec2<f32>(0.06711056, 0.00583715))));

  var occ = 0.0;
  for (var i: i32 = 0; i < sample_count; i = i + 1) {
    let fi = (f32(i) + 0.5) / f32(sample_count);
    let turns = noise + f32(i) * 0.38196601;
    let r_px = 1.0 + (screen_rad_px - 1.0) * sqrt(fi);
    let suv = uv0 + ssao_cos_sin_turns(turns) * r_px * inv_dims;
    if (any(suv < vec2<f32>(0.0)) || any(suv >= vec2<f32>(1.0))) {
      continue;
    }
    let spx = clamp(vec2<i32>(suv * dims_f), vec2<i32>(0), dims - vec2<i32>(1));
    if (all(spx == px)) {
      continue;
    }
    let sd = textureLoad(t_scene_depth, spx, 0);
    if (sd <= 0.0) {
      continue;
    }
    let sp = proj_reconstruct_view_pos((vec2<f32>(spx) + 0.5) * inv_dims, sd);
    let diff = sp - p0;
    let dist = length(diff);
    if (dist > 1e-4 && dist < radius && abs(diff.z) < thickness) {
      let dir = diff / dist;
      let ndotd = max(dot(n, dir) - bias, 0.0);
      let falloff = 1.0 - (dist / radius);
      occ = occ + ndotd * falloff * falloff;
    }
  }
  return clamp(1.0 - (occ / f32(sample_count)) * intensity * 2.4, 0.15, 1.0);
}

fn evaluate_directional_effects(in: VsOut) -> vec4<f32> {
  let idims = vec2<i32>(textureDimensions(t_scene_depth, 0));
  let dims = max(vec2<f32>(idims), vec2<f32>(1.0));
  let px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), idims - vec2<i32>(1));
  let depth = textureLoad(t_scene_depth, px, 0);
  if (depth <= 0.0) {
    return vec4<f32>(1.0, 1.0, 1.0, 1.0);
  }
  let world_pos = proj_world_pos(px, dims, depth);
  let geom_n = proj_reconstruct_normal(px, idims, dims, depth, world_pos);
  var shadow = 1.0;
  if (u_proj.effects.x > 0.5 && u_view.light_meta.y != 0u) {
    let cam_dist = length(u_view.camera_pos_exposure.xyz - world_pos);
    let raw_vis = eval_shadow(world_pos, geom_n, cam_dist, in.pos.xy);
    shadow = mix(1.0, raw_vis, clamp(u_proj.cs_proj_meta.w, 0.0, 1.0));
  }
  if (u_proj.effects.y > 0.5 && shadow > 0.0) {
    shadow = shadow * proj_contact_shadow(px, idims, dims, depth, world_pos, geom_n);
  }
  var ao = 1.0;
  if (u_proj.effects.w > 0.5) {
    ao = proj_inline_ao(px, idims, depth);
  }
  return vec4<f32>(shadow, 1.0, 1.0, ao);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) f32 {
  return evaluate_directional_effects(in).r;
}

@fragment
fn fs_directional_rgba(in: VsOut) -> @location(0) vec4<f32> {
  return evaluate_directional_effects(in);
}

struct PunctualProjectionVertex {
  @builtin(position) position: vec4<f32>,
  @location(0) @interpolate(flat) lightSlot: u32,
};

@vertex
fn vs_punctual(
  @builtin(vertex_index) index: u32,
  @builtin(instance_index) slot: u32,
) -> PunctualProjectionVertex {
  var positions = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(3.0, -1.0),
    vec2<f32>(-1.0, 3.0),
  );
  let p = positions[index];
  return PunctualProjectionVertex(vec4<f32>(p.x, p.y, 1.0, 1.0), slot);
}

// Outward CCW winding under Standard-Z perspective (det(proj) < 0 flips NDC handedness).
const SHADOW_FRUSTUM_TRIANGLES = array<u32, 36>(
  0u, 1u, 2u, 1u, 3u, 2u, 4u, 6u, 5u, 5u, 6u, 7u,
  0u, 4u, 1u, 1u, 4u, 5u, 2u, 3u, 6u, 3u, 7u, 6u,
  0u, 2u, 4u, 2u, 6u, 4u, 1u, 5u, 3u, 3u, 5u, 7u,
);

@vertex
fn vs_spot_volume(
  @builtin(vertex_index) index: u32,
  @builtin(instance_index) slot: u32,
) -> PunctualProjectionVertex {
  let corner = SHADOW_FRUSTUM_TRIANGLES[index];
  let light = s_lights[slot];
  let tile = min(max(light.flags_meta.z, 1u) - 1u, 3u);
  let shadow_clip = vec4<f32>(
    f32(corner & 1u) * 2.0 - 1.0,
    f32((corner >> 1u) & 1u) * 2.0 - 1.0,
    f32(corner >> 2u),
    1.0,
  );
  let clip = u_proj.spot_volume[tile] * shadow_clip;
  return PunctualProjectionVertex(clip, slot);
}

const PHI: f32 = 1.61803398875;
const SPHERE_PROXY = array<vec3<f32>, 12>(
  vec3<f32>(-1.0, PHI, 0.0), vec3<f32>(1.0, PHI, 0.0),
  vec3<f32>(-1.0, -PHI, 0.0), vec3<f32>(1.0, -PHI, 0.0),
  vec3<f32>(0.0, -1.0, PHI), vec3<f32>(0.0, 1.0, PHI),
  vec3<f32>(0.0, -1.0, -PHI), vec3<f32>(0.0, 1.0, -PHI),
  vec3<f32>(PHI, 0.0, -1.0), vec3<f32>(PHI, 0.0, 1.0),
  vec3<f32>(-PHI, 0.0, -1.0), vec3<f32>(-PHI, 0.0, 1.0),
);
const SPHERE_PROXY_TRIANGLES = array<u32, 60>(
  0u,11u,5u, 0u,5u,1u, 0u,1u,7u, 0u,7u,10u, 0u,10u,11u,
  1u,5u,9u, 5u,11u,4u, 11u,10u,2u, 10u,7u,6u, 7u,1u,8u,
  3u,9u,4u, 3u,4u,2u, 3u,2u,6u, 3u,6u,8u, 3u,8u,9u,
  4u,9u,5u, 2u,4u,11u, 6u,2u,10u, 8u,6u,7u, 9u,8u,1u,
);

@vertex
fn vs_point_volume(
  @builtin(vertex_index) index: u32,
  @builtin(instance_index) slot: u32,
) -> PunctualProjectionVertex {
  let light = s_lights[slot];
  let n = SPHERE_PROXY[SPHERE_PROXY_TRIANGLES[index]];
  let radius = max(light.position_range.w, 0.01);
  let world = light.position_range.xyz + (0.662 * radius) * n;
  let clip = u_view.view_proj * vec4<f32>(world, 1.0);
  return PunctualProjectionVertex(clip, slot);
}

fn eval_point_shadow_single(
  base_slot: u32,
  light_pos: vec3<f32>,
  near_z: f32,
  far_z: f32,
  world_pos: vec3<f32>,
  n: vec3<f32>,
  depth_bias: f32,
  normal_bias: f32,
) -> f32 {
  let ecs_bias_mode = u_view.point_shadow_bias.z > 0.5;
  var d = (world_pos + n * normal_bias) - light_pos;
  if (ecs_bias_mode) {
    let raw_to_light = light_pos - world_pos;
    let raw_dist = max(length(raw_to_light), 1e-4);
    let l_dir = raw_to_light / raw_dist;
    let cols_f = max(f32(max(u32(u_view.shadow_atlas_meta.z + 0.5), 1u)), 1.0);
    let face_res = max((1.0 / cols_f) / max(u_view.shadow_atlas_meta.x, 1e-6), 1.0);
    let normal_scale = select(2.0 * raw_dist / face_res, 1.0, u_view.point_shadow_bias.w > 0.5);
    let normal_off = n * (normal_bias * normal_scale);
    let depth_off = l_dir * min(max(depth_bias, 0.0), max(raw_dist - near_z * 0.5, 0.0));
    d = (world_pos + normal_off + depth_off) - light_pos;
  }
  let ad = abs(d);
  var face: u32 = 0u;
  var z_eye: f32 = 1.0;
  var ndc_xy = vec2<f32>(0.0);
  if (ad.x >= ad.y && ad.x >= ad.z) {
    if (d.x >= 0.0) {
      face = 0u;
      z_eye = d.x;
      ndc_xy = vec2<f32>(d.z, d.y) / z_eye;
    } else {
      face = 1u;
      z_eye = -d.x;
      ndc_xy = vec2<f32>(-d.z, d.y) / z_eye;
    }
  } else if (ad.y >= ad.x && ad.y >= ad.z) {
    if (d.y >= 0.0) {
      face = 2u;
      z_eye = d.y;
      ndc_xy = vec2<f32>(d.x, d.z) / z_eye;
    } else {
      face = 3u;
      z_eye = -d.y;
      ndc_xy = vec2<f32>(d.x, -d.z) / z_eye;
    }
  } else {
    if (d.z >= 0.0) {
      face = 4u;
      z_eye = d.z;
      ndc_xy = vec2<f32>(-d.x, d.y) / z_eye;
    } else {
      face = 5u;
      z_eye = -d.z;
      ndc_xy = vec2<f32>(d.x, d.y) / z_eye;
    }
  }
  let in_range = z_eye > near_z && z_eye < far_z;
  let tile_uv = clamp(vec2<f32>(ndc_xy.x * 0.5 + 0.5, 0.5 - ndc_xy.y * 0.5), vec2<f32>(0.0), vec2<f32>(1.0));
  let slot = base_slot + face;
  let cols_u = max(u32(u_view.shadow_atlas_meta.z + 0.5), 1u);
  let cols = f32(cols_u);
  let rows = max(u_view.shadow_atlas_meta.w, 1.0);
  let col = f32(slot % cols_u);
  let row = f32(slot / cols_u);
  let rect_xy = vec2<f32>(col / cols, row / rows);
  let rect_zw = vec2<f32>(1.0 / cols, 1.0 / rows);
  let texel = u_view.shadow_atlas_meta.xy;
  let min_uv = rect_xy + texel;
  let max_uv = rect_xy + rect_zw - texel;
  let atlas_uv = clamp(rect_xy + tile_uv * rect_zw, min_uv, max_uv);
  let safe_z = max(z_eye, near_z);
  let ndc_z = (far_z * (safe_z - near_z)) / max(safe_z * (far_z - near_z), 1e-5);
  let cmp_depth = select(ndc_z - depth_bias, clamp(ndc_z - 0.0005, 0.0, 1.0), ecs_bias_mode);
  return select(1.0, textureSampleCompareLevel(t_shadow, s_shadow, atlas_uv, cmp_depth), in_range);
}

fn eval_point_projection(in: PunctualProjectionVertex, basic: bool) -> vec4<f32> {
  let idims = vec2<i32>(textureDimensions(t_scene_depth, 0));
  let dims = max(vec2<f32>(idims), vec2<f32>(1.0));
  let px = clamp(vec2<i32>(in.position.xy), vec2<i32>(0), idims - vec2<i32>(1));
  let depth = textureLoad(t_scene_depth, px, 0);
  if (depth <= 0.0) { return vec4<f32>(1.0); }
  let world_pos = proj_world_pos(px, dims, depth);
  let light = s_lights[in.lightSlot];
  let to_l = light.position_range.xyz - world_pos;
  let rng = light.position_range.w;
  if (rng > 0.0 && dot(to_l, to_l) >= rng * rng) {
    return vec4<f32>(1.0);
  }
  let p_cast = point_shadow_for(in.lightSlot);
  if (p_cast.x < 0.0) { return vec4<f32>(1.0); }
  let p_slot = u32(p_cast.y);
  let p_sh_int = clamp(light.extra.z, 0.0, 1.0);
  let p_near = max(p_cast.z, 0.02);
  let p_far = max(p_cast.w, p_near + 0.5);
  let p_has_bias = light.direction_intensity.z > 0.5;
  let p_bias = select(u_view.ground_color_bias.w, light.direction_intensity.x, p_has_bias);
  let p_nbias = select(0.04, max(light.direction_intensity.y, 0.0), p_has_bias);
  let geom_n = proj_reconstruct_normal(px, idims, dims, depth, world_pos);
  var raw_vis = 1.0;
  if (basic) {
    raw_vis = eval_point_shadow_single(p_slot, light.position_range.xyz, p_near, p_far, world_pos, geom_n, p_bias, p_nbias);
  } else {
    raw_vis = sample_point_shadow_pcf(p_slot, light.position_range.xyz, p_near, p_far, world_pos, geom_n, p_bias, p_nbias);
  }
  let vis = mix(1.0, raw_vis, p_sh_int);
  return vec4<f32>(vis);
}

@fragment
fn fs_point(in: PunctualProjectionVertex) -> @location(0) vec4<f32> {
  return eval_point_projection(in, false);
}

@fragment
fn fs_point_basic(in: PunctualProjectionVertex) -> @location(0) vec4<f32> {
  return eval_point_projection(in, true);
}

fn eval_spot_gather(slot: u32, world_pos: vec3<f32>) -> vec2<f32> {
  let shadow_clip = u_view.spot_shadow_vp[slot] * vec4<f32>(world_pos, 1.0);
  let shadow_ndc = shadow_clip.xyz / max(shadow_clip.w, 1e-5);
  let tile_uv = vec2<f32>(shadow_ndc.x * 0.5 + 0.5, 0.5 - shadow_ndc.y * 0.5);
  let in_bounds = tile_uv.x >= 0.002 && tile_uv.x <= 0.998 &&
    tile_uv.y >= 0.002 && tile_uv.y <= 0.998 &&
    shadow_ndc.z >= 0.0 && shadow_ndc.z <= 1.0;
  if (!in_bounds) { return vec2<f32>(1.0, 0.0); }
  let rect = u_view.spot_shadow_atlas_rect[slot];
  let texel = u_view.shadow_atlas_meta.xy;
  let min_uv = rect.xy + texel * 1.5;
  let max_uv = rect.xy + rect.zw - texel * 1.5;
  let atlas_uv = clamp(rect.xy + tile_uv * rect.zw, min_uv, max_uv);
  let ref_d = clamp(shadow_ndc.z - u_view.ground_color_bias.w, 0.0, 1.0);
  let g0 = textureGather(t_shadow, s_depth_nonfilter, atlas_uv);
  let g1 = textureGather(t_shadow, s_depth_nonfilter, clamp(atlas_uv + vec2<f32>(texel.x, 0.0), min_uv, max_uv));
  let g2 = textureGather(t_shadow, s_depth_nonfilter, clamp(atlas_uv + vec2<f32>(0.0, texel.y), min_uv, max_uv));
  let g3 = textureGather(t_shadow, s_depth_nonfilter, clamp(atlas_uv + texel, min_uv, max_uv));
  let lit0 = dot(select(vec4<f32>(0.0), vec4<f32>(1.0), vec4<f32>(ref_d) <= g0), vec4<f32>(0.25));
  let lit1 = dot(select(vec4<f32>(0.0), vec4<f32>(1.0), vec4<f32>(ref_d) <= g1), vec4<f32>(0.25));
  let lit2 = dot(select(vec4<f32>(0.0), vec4<f32>(1.0), vec4<f32>(ref_d) <= g2), vec4<f32>(0.25));
  let lit3 = dot(select(vec4<f32>(0.0), vec4<f32>(1.0), vec4<f32>(ref_d) <= g3), vec4<f32>(0.25));
  return vec2<f32>((lit0 + lit1 + lit2 + lit3) * 0.25, 1.0);
}

fn eval_spot_projection(in: PunctualProjectionVertex, use_gather: bool) -> vec4<f32> {
  let idims = vec2<i32>(textureDimensions(t_scene_depth, 0));
  let dims = max(vec2<f32>(idims), vec2<f32>(1.0));
  let px = clamp(vec2<i32>(in.position.xy), vec2<i32>(0), idims - vec2<i32>(1));
  let depth = textureLoad(t_scene_depth, px, 0);
  if (depth <= 0.0) { return vec4<f32>(1.0); }
  let world_pos = proj_world_pos(px, dims, depth);
  let light = s_lights[in.lightSlot];
  let to_l = light.position_range.xyz - world_pos;
  let rng = light.position_range.w;
  if (rng > 0.0 && dot(to_l, to_l) >= rng * rng) {
    return vec4<f32>(1.0);
  }
  let spot_slot_i = spot_shadow_for(in.lightSlot);
  if (spot_slot_i < 0) { return vec4<f32>(1.0); }
  let slot = u32(spot_slot_i);
  let fade_weight = u_proj.spot_fade[min(slot, 3u)];
  if (fade_weight <= 0.0) { return vec4<f32>(1.0); }
  let extra = light.extra;
  let geom_n = proj_reconstruct_normal(px, idims, dims, depth, world_pos);
  var sp = vec2<f32>(1.0, 0.0);
  let sp_sh = decode_light_shadow_params(extra);
  if (use_gather) {
    sp = eval_spot_gather(slot, world_pos);
  } else {
    let l_dir = normalize(to_l);
    sp = sample_spot_shadow_pcf(slot, world_pos, geom_n, l_dir, sp_sh.y, sp_sh.z);
  }
  if (sp.y <= 0.5) { return vec4<f32>(1.0); }
  return vec4<f32>(mix(1.0, sp.x, sp_sh.x * clamp(fade_weight, 0.0, 1.0)));
}

@fragment
fn fs_spot(in: PunctualProjectionVertex) -> @location(0) vec4<f32> {
  return eval_spot_projection(in, false);
}

@fragment
fn fs_spot_compact(in: PunctualProjectionVertex) -> @location(0) vec4<f32> {
  return eval_spot_projection(in, false);
}

@fragment
fn fs_spot_gather(in: PunctualProjectionVertex) -> @location(0) vec4<f32> {
  return eval_spot_projection(in, true);
}
`;

// ---------------------------------------------------------------------------
// WGSL: Forward Screen-Shadow Receiver (`fs_forward_sun_shadow`)
// Uses LAYOUT_FAMILY_FORWARD_SCREEN_SHADOW:
//   @group(0) binding 0  : u_view (dynamic uniform)
//   @group(0) binding 12 : t_light_cookie (texture_2d_array<f32>)
//   @group(0) binding 29 : forwardScreenSurface (texture_2d<f32>)
//   @group(0) binding 34 : u_sky_sh (uniform)
//   @group(0) binding 35 : u_view_skylight (uniform — directional/AO flags + per-light channel map)
//   @group(1) binding 0..6 (+ optional 7..8 displacement) : material
//   @group(2) binding 0  : s_objects
//   @group(2) binding 1  : s_lights
//   @group(2) binding 6  : s_env_cube (filtering sampler)
//   @group(2) binding 12 : s_light_modifiers (storage)
//   @group(2) binding 13 : s_light_modifier (filtering sampler)
//   @group(2) binding 32 : t_prefilter_map (texture_2d<f32> — ONLY textureView in group 2!)
//   @group(3) binding 0  : s_instance_rows
// ---------------------------------------------------------------------------
export interface ForwardScreenShadowReceiverCustomOptions {
  readonly skinned?: boolean | undefined;
  readonly extraVec4Count?: number | undefined;
  readonly extraGroup1BindingsWgsl?: string | undefined;
  readonly helperWgsl?: string | undefined;
  readonly vsDeformWgsl?: string | undefined;
  readonly fsSurfaceWgsl?: string | undefined;
}

export function buildForwardScreenShadowReceiverWgsl(
  custom?: ForwardScreenShadowReceiverCustomOptions,
): string {
  const extraVec4 = custom?.extraVec4Count ?? 0;
  const matStruct =
    extraVec4 > 0
      ? `struct MaterialUniform {
  albedo: vec4<f32>,
  pbr_params: vec4<f32>,
  emissive_occ: vec4<f32>,
  normal_extra: vec4<f32>,
  uv_xform0: vec4<f32>,
  uv_xform1: vec4<f32>,
  physical0: vec4<f32>,
  physical1: vec4<f32>,
  physical2: vec4<f32>,
  physical3: vec4<f32>,
  clip_control: vec4<f32>,
  clip_planes: array<vec4<f32>, 6>,
  transmission0: vec4<f32>,
  transmission1: vec4<f32>,
  subsurface: vec4<f32>,
  extra: array<vec4<f32>, ${extraVec4}>,
};`
      : `struct MaterialUniform {
  albedo: vec4<f32>,
  pbr_params: vec4<f32>,
  emissive_occ: vec4<f32>,
  normal_extra: vec4<f32>,
  uv_xform0: vec4<f32>,
  uv_xform1: vec4<f32>,
  physical0: vec4<f32>,
  physical1: vec4<f32>,
  physical2: vec4<f32>,
  physical3: vec4<f32>,
  clip_control: vec4<f32>,
  clip_planes: array<vec4<f32>, 6>,
  transmission0: vec4<f32>,
  transmission1: vec4<f32>,
  subsurface: vec4<f32>,
};`;

  const extraGroup1 = custom?.extraGroup1BindingsWgsl ? `\n${custom.extraGroup1BindingsWgsl}` : '';
  const helpers = custom?.helperWgsl ? `${custom.helperWgsl}\n` : '';
  const vsDeform = custom?.vsDeformWgsl ? `\n${custom.vsDeformWgsl}\n` : '';
  const fsSurface = custom?.fsSurfaceWgsl ? `\n${custom.fsSurfaceWgsl}\n` : '';

  // Build direct lighting loop using screen-space shadow channels and group(0) binding(12) cookie
  const rawDirectLoop = kernelPbrDirectLighting(false, true, true);
  // Replace raw directional/contact shadow sampling and add screen-space punctual shadow lookup
  const cleanedDirectLoop = rawDirectLoop
    .replace(
      'let dir_shadow = select(1.0, eval_shadow(in.world_pos, geom_n, cam_dist, in.pos.xy), in.obj_meta.x != 0u);',
      'let dir_shadow = select(1.0, select(1.0, screen_vis.r, u_view_skylight.flags.x > 0.5), in.obj_meta.x != 0u);',
    )
    .replace(
      'let dir_sh_int = decode_light_shadow_params(light.extra).x;\n        atten = mix(1.0, dir_shadow, dir_sh_int);',
      'atten = dir_shadow;\n        contact_applied = true;',
    )
    .replace(
      /else if \(\s*in\.obj_meta\.x != 0u &&\s*light\.flags_meta\.y != 0u &&\s*light\.flags_meta\.z > 0u &&\s*u_view\.light_meta\.y != 0u\s*\) \{[\s\S]*?\n {6}\}/,
      '',
    )
    .replace(
      /\n {6}if \(!contact_applied\) \{[\s\S]*?\n {6}\}/,
      `\n      if (!contact_applied) {
        contact_applied = true;
        if ((u_view.view_flags.x & 64u) != 0u && shadow_idx == 0xffffffffu && !is_transparent && in.obj_meta.x != 0u) {
          atten = atten * dir_shadow;
        }
      }`,
    )
    .replace(
      '    if (atten > 0.0) {',
      `    if (kind != 0u && atten > 0.0 && in.obj_meta.x != 0u) {
      let _proj_ch = screen_shadow_channel(i);
      if (_proj_ch > 0u) {
        let _p_vis = select(
          select(screen_vis.r, screen_vis.g, _proj_ch == 2u),
          select(screen_vis.b, screen_vis.a, _proj_ch == 4u),
          _proj_ch >= 3u,
        );
        atten = atten * _p_vis;
      }
    }
    if (atten > 0.0) {`,
    )
    .replaceAll(
      'kernel_light_modulation(i, light, in.world_pos)',
      'screen_light_modulation(i, light, in.world_pos)',
    );

  return /* wgsl */ `
const PI: f32 = 3.14159265359;

${KERNEL_STANDARD_VIEW_UNIFORM}

${matStruct}

${KERNEL_SCENE_OBJECT}

struct SceneLightGpu {
  position_range: vec4<f32>,
  direction_intensity: vec4<f32>,
  color_outer_cos: vec4<f32>,
  flags_meta: vec4<u32>,
  extra: vec4<f32>,
  source_ext: vec4<f32>,
};

struct LightTreeNode {
  box_min: vec3<f32>,
  skip: u32,
  box_max: vec3<f32>,
  light: u32,
};

struct SceneLightModifier {
  axis_x: vec4<f32>,
  axis_y: vec4<f32>,
  projection: vec4<f32>,
  slices: vec4<u32>,
};

struct SkyShPolynomial {
  coeffs: array<vec4<f32>, 7>,
};

struct ViewSkylightScreenShadow {
  flags: vec4<f32>,
  channels: array<vec4<u32>, 4>,
};

@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(0) @binding(12) var t_light_cookie: texture_2d_array<f32>;
@group(0) @binding(29) var forwardScreenSurface: texture_2d<f32>;
@group(0) @binding(34) var<uniform> skySh: SkyShPolynomial;
@group(0) @binding(35) var<uniform> u_view_skylight: ViewSkylightScreenShadow;

@group(1) @binding(0) var<uniform> u_mat: MaterialUniform;
@group(1) @binding(1) var t_albedo: texture_2d<f32>;
@group(1) @binding(2) var s_albedo: sampler;
@group(1) @binding(3) var t_normal: texture_2d<f32>;
@group(1) @binding(4) var t_metallic_roughness: texture_2d<f32>;
@group(1) @binding(5) var t_emissive: texture_2d<f32>;
@group(1) @binding(6) var t_occlusion: texture_2d<f32>;${extraGroup1}

@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(2) @binding(1) var<storage, read> s_lights: array<SceneLightGpu>;
@group(2) @binding(6) var s_env_cube: sampler;
@group(2) @binding(12) var<storage, read> s_light_modifiers: array<SceneLightModifier>;
@group(2) @binding(13) var s_light_modifier: sampler;
@group(2) @binding(14) var<storage, read> s_light_tree: array<LightTreeNode>;
@group(2) @binding(32) var prefilterMap: texture_2d<f32>;

@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

struct VsOut {
  @invariant @builtin(position) pos: vec4<f32>,
  @location(0) world_pos: vec3<f32>,
  @location(1) world_n: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) tint: vec4<f32>,
  @location(4) @interpolate(flat) obj_meta: vec3<u32>,
  @location(5) world_t: vec4<f32>,
  @location(6) v_color: vec3<f32>,
  @location(7) v_alpha: f32,
  @location(8) local_pos: vec3<f32>,
  @location(9) world_b: vec3<f32>,
};

${helpers}
@vertex
fn vs_scene_index(
  @location(0) pos: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) tangent: vec4<f32>,
  @builtin(instance_index) inst: u32,
) -> VsOut {
  let obj_idx = s_instance_rows[inst];
  let obj = s_objects[obj_idx];
  var local_pos = pos;
  var local_n = normal;${vsDeform}
  let model_mat = obj.world;
  let wp = model_mat * vec4<f32>(local_pos, 1.0);
  var out: VsOut;
  out.pos = u_view.view_proj * wp;
  out.world_pos = wp.xyz;
  out.local_pos = local_pos;
  let c0 = model_mat[0].xyz;
  let c1 = model_mat[1].xyz;
  let c2 = model_mat[2].xyz;
  let det_sign = select(1.0, -1.0, dot(c0, cross(c1, c2)) < 0.0);
  let wn = (cross(c1, c2) * local_n.x + cross(c2, c0) * local_n.y + cross(c0, c1) * local_n.z) * det_sign;
  let n_len = length(wn);
  out.world_n = select(vec3<f32>(0.0, 0.0, 0.0), wn / n_len, n_len > 1e-6);
  out.uv = uv;
  let has_tint = dot(obj.params0, obj.params0) > 1e-6;
  out.tint = select(vec4<f32>(1.0, 1.0, 1.0, 1.0), obj.params0, has_tint);
  out.obj_meta = vec3<u32>(select(0u, 1u, obj.params1.z > -0.5 && obj.params1.z < 1.5), ~bitcast<u32>(obj.params1.y), bitcast<u32>(obj.params1.x));
  let has_vcolor = tangent.w > 1.5;
  out.v_color = select(vec3<f32>(1.0, 1.0, 1.0), tangent.xyz, has_vcolor);
  out.v_alpha = select(1.0, select(1.0, clamp(tangent.w - 3.0, 0.0, 1.0), tangent.w >= 2.5), has_vcolor);
  let has_tangent = !has_vcolor && abs(tangent.w) > 0.5;
  if (has_tangent) {
    let wt = (model_mat * vec4<f32>(tangent.xyz, 0.0)).xyz;
    let t_len = length(wt);
    let t_norm = select(vec3<f32>(1.0, 0.0, 0.0), wt / t_len, t_len > 1e-6);
    out.world_t = vec4<f32>(t_norm, tangent.w * det_sign);
    out.world_b = cross(out.world_n, t_norm) * (tangent.w * det_sign);
  } else {
    out.world_t = vec4<f32>(0.0, 0.0, 0.0, 0.0);
    out.world_b = vec3<f32>(0.0, 0.0, 0.0);
  }
  return out;
}

${KERNEL_WGSL_IBL_ENERGY_COMP}
${kernelWgslApplyFog('u_view', 'apply_view_fog', true)}
${kernelWgslApplyTransparentAerial('u_view', 'apply_transparent_aerial')}
${kernelWgslTransformUv('u_mat', 'transform_mat_uv')}
${KERNEL_WGSL_PERTURB_NORMAL_ARB}
${KERNEL_WGSL_HDR_GUARD}
${ALPHA_HASH_WGSL}
${KERNEL_WGSL_SPECULAR_AA}
${KERNEL_MATERIAL_CLIP_HELPER}
${KERNEL_WGSL_LOD_COVERAGE}

fn lightingChannelsMatch(light_mask: u32, receiver_mask: u32) -> bool {
  return (light_mask & receiver_mask) != 0u;
}

fn kernel_light_in_range(_light_index: u32, _light: SceneLightGpu, _world_pos: vec3<f32>) -> bool {
  return true;
}

fn kernel_cloud_shadow(_to_light: vec3<f32>, _world_pos: vec3<f32>) -> f32 {
  return 1.0;
}

fn screen_shadow_channel(light_idx: u32) -> u32 {
  if (light_idx >= 64u) { return 0u; }
  let vec_idx = light_idx >> 4u;
  let comp_idx = (light_idx >> 2u) & 3u;
  let shift = (light_idx & 3u) * 8u;
  return (u_view_skylight.channels[vec_idx][comp_idx] >> shift) & 0xffu;
}

fn screen_spot_cookie_dir(outgoing: vec3<f32>, light_dir: vec3<f32>, roll: f32) -> vec3<f32> {
  let d_len = length(light_dir);
  let forward = select(vec3<f32>(0.0, -1.0, 0.0), light_dir / d_len, d_len > 1e-6);
  let up_ref = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(forward.y) > 0.99);
  let base_x = normalize(cross(up_ref, forward));
  let base_y = cross(forward, base_x);
  let cr = cos(roll);
  let sr = sin(roll);
  let ax = base_x * cr + base_y * sr;
  let ay = -base_x * sr + base_y * cr;
  let d = normalize(outgoing);
  return vec3<f32>(dot(d, ax), dot(d, ay), dot(d, forward));
}

fn screen_light_modulation(light_index: u32, light: SceneLightGpu, world_pos: vec3<f32>) -> vec3<f32> {
  let index = light_index + 1u;
  if (index >= arrayLength(&s_light_modifiers)) { return vec3<f32>(1.0); }
  let modifier = s_light_modifiers[index];
  let cookie_slice = modifier.slices.y;
  if (cookie_slice == 0u && modifier.projection.z == 0.0) { return vec3<f32>(1.0); }
  let outgoing = world_pos - light.position_range.xyz;
  if (dot(outgoing, outgoing) <= 1e-12) { return vec3<f32>(1.0); }
  var cookie = vec3<f32>(1.0);
  if (light.flags_meta.x == 2u && cookie_slice > 0u) {
    let dir = screen_spot_cookie_dir(outgoing, light.direction_intensity.xyz, modifier.projection.x);
    let cos_outer = max(light.color_outer_cos.w, 1e-4);
    let tan_outer = sqrt(max(1.0 - cos_outer * cos_outer, 1e-6)) / cos_outer;
    let denom = max(dir.z * tan_outer, 1e-5);
    let uv = vec2<f32>(0.5 + 0.5 * (dir.x / denom) * modifier.projection.y, 0.5 - 0.5 * (dir.y / denom));
    if (dir.z > 0.0 && uv.x >= 0.0 && uv.x <= 1.0 && uv.y >= 0.0 && uv.y <= 1.0) {
      cookie = textureSampleLevel(t_light_cookie, s_light_modifier, uv, cookie_slice - 1u, 0.0).rgb;
    } else {
      cookie = vec3<f32>(0.0);
    }
  }
  let range_term = dot(outgoing, outgoing) * modifier.projection.z;
  let range_factor = clamp(1.0 - range_term * range_term, 0.0, 1.0);
  return cookie * range_factor * range_factor;
}

${PROJ_PBR_BRDF_ONLY_LIB}

@fragment
fn fs_forward_sun_shadow(in: VsOut, @builtin(front_facing) is_front: bool) -> @location(0) vec4<f32> {
  let mat_uv = transform_mat_uv(in.uv);
  let dpos_dx = dpdx(in.world_pos);
  let dpos_dy = dpdy(in.world_pos);
  let duv_dx = dpdx(mat_uv);
  let duv_dy = dpdy(mat_uv);
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), (mat_flags & 16u) != 0u);
  let tex = textureSample(t_albedo, s_albedo, sample_uv);
  let n_sample_raw = textureSample(t_normal, s_albedo, mat_uv).xyz;
  let mr_tex = textureSample(t_metallic_roughness, s_albedo, mat_uv);
  let occ_tex_raw = textureSample(t_occlusion, s_albedo, mat_uv);
  let occ_tex = select(occ_tex_raw.r, 1.0, (mat_flags & 32768u) != 0u);
  let alpha_ch = (mat_flags >> 16u) & 3u;
  let ind_alpha = select(
    select(occ_tex_raw.r, occ_tex_raw.g, alpha_ch == 1u),
    select(occ_tex_raw.b, occ_tex_raw.a, alpha_ch == 3u),
    alpha_ch >= 2u,
  );
  let eff_tex_a = select(tex.a, tex.a * ind_alpha, (mat_flags & 32768u) != 0u);
  let emissive_tex = textureSample(t_emissive, s_albedo, mat_uv).rgb;
  let v_col = select(vec3<f32>(1.0, 1.0, 1.0), in.v_color, (mat_flags & 32u) != 0u);
  let v_a = select(1.0, in.v_alpha, (mat_flags & 32u) != 0u);
  var base = tex.rgb * u_mat.albedo.rgb * in.tint.rgb * v_col;
  var alpha = clamp(eff_tex_a * u_mat.albedo.a * in.tint.a * v_a, 0.0, 1.0);
  var alpha_cutoff = u_mat.pbr_params.z;
  let use_flat = (mat_flags & 128u) != 0u || dot(in.world_n, in.world_n) < 1e-6;
  let flat_cross = cross(dpos_dy, dpos_dx);
  let flat_len = length(flat_cross);
  let flat_n = select(vec3<f32>(0.0, 1.0, 0.0), flat_cross / flat_len, flat_len > 1e-8);
  let in_n_len2 = dot(in.world_n, in.world_n);
  let safe_in_n = in.world_n * inverseSqrt(max(in_n_len2, 1e-12));
  let raw_n = select(safe_in_n, flat_n, use_flat);
  let eff_front = is_front != ((mat_flags & 4096u) != 0u);
  let geom_n = select(select(-raw_n, raw_n, eff_front), raw_n, use_flat);
  var n = geom_n;
  let _bump_h0 = textureSampleGrad(t_normal, s_albedo, mat_uv, duv_dx, duv_dy).r;
  let _bump_hx = textureSampleGrad(t_normal, s_albedo, mat_uv + duv_dx, duv_dx, duv_dy).r;
  let _bump_hy = textureSampleGrad(t_normal, s_albedo, mat_uv + duv_dy, duv_dx, duv_dy).r;
  let _bump_n = perturbBumpNormal(in.world_pos, geom_n, u_mat.physical2.w * vec2<f32>(_bump_hx - _bump_h0, _bump_hy - _bump_h0), select(-1.0, 1.0, eff_front));
  if ((mat_flags & 4u) != 0u) {
    n = decode_tangent_normal(n_sample_raw, u_mat.normal_extra.xy, geom_n, in.world_t, in.world_b, dpos_dx, dpos_dy, duv_dx, duv_dy, eff_front);
  } else if ((mat_flags & 16384u) != 0u) {
    n = _bump_n;
  }
  let normal_spread = select(geometricNormalSpread(geom_n), 0.0, use_flat);
  var roughness = clamp(specularAntiAliasedRoughness(max(u_mat.pbr_params.x * mr_tex.g, 0.04), normal_spread), 0.04, 1.0);
  var metallic = clamp(u_mat.pbr_params.y * mr_tex.b, 0.0, 1.0);
  var specular_intensity = max(u_mat.physical2.z, 0.0);
  var ao = mix(1.0, occ_tex, clamp(u_mat.emissive_occ.w, 0.0, 1.0));
  var emissive = u_mat.emissive_occ.rgb * emissive_tex;${fsSurface}
  let _ah_temporal = select(0.0, 1.0, (u_view.view_flags.x & 512u) != 0u);
  let _ah_rot = fract(f32(u_view.view_flags.x >> 16u) * 0.61803398875);
  alphaHashTemporalSample = vec4<f32>(in.pos.xy, _ah_rot, _ah_temporal);
  let _ah_deriv = max(length(dpdx(in.local_pos)), length(dpdy(in.local_pos)));
  let alpha_hash_t = alphaHashThreshold(in.local_pos, _ah_deriv);
  applyLodCoverage(in.pos.xy, bitcast<f32>(in.obj_meta.z));
  if ((mat_flags & 2u) != 0u && alpha <= alpha_cutoff) {
    discard;
  }
  if ((mat_flags & 256u) != 0u && alpha < alpha_hash_t) {
    discard;
  }
  let has_cp0 = dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0;
  let has_cp1 = dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0;
  if (has_cp0 || has_cp1) {
    let c0 = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0;
    let c1 = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w < 0.0;
    let cam_clipped = select(
      select(c0 || c1, c0 && c1, u_view.clip_meta.x > 0.5),
      select(c1, c0, has_cp0),
      !(has_cp0 && has_cp1),
    );
    if (cam_clipped) {
      discard;
    }
  }
  if (clippedByMaterialPlanes(in.world_pos, false)) {
    discard;
  }
  let is_transparent = (mat_flags & 1u) != 0u;
  let is_no_blending = (mat_flags & 2048u) != 0u;
  if (!is_transparent && !is_no_blending) {
    alpha = 1.0;
  }
  let is_premul = (mat_flags & 1024u) != 0u;
  let is_additive = (mat_flags & 8192u) != 0u;
  let skip_fog = (mat_flags & 64u) != 0u;
  if ((mat_flags & 8u) != 0u) {
    let unlit_raw = base * u_view.camera_pos_exposure.w;
    let unlit_hdr = select(apply_view_fog(unlit_raw, in.world_pos, is_additive), unlit_raw, skip_fog);
    return vec4<f32>(kernel_sanitize_signed_hdr(unlit_hdr), alpha);
  }

  let screen_dims = vec2<i32>(textureDimensions(forwardScreenSurface, 0));
  let screen_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), max(screen_dims - vec2<i32>(1), vec2<i32>(0)));
  let screen_vis = textureLoad(forwardScreenSurface, screen_px, 0);

${cleanedDirectLoop}

  let base_diff = base * (1.0 - transmission);
  let hemi_dir = u_view.fog_params2.yzw;
  let hemi_len = length(hemi_dir);
  let hemi_up = select(vec3<f32>(0.0, 1.0, 0.0), hemi_dir / hemi_len, hemi_len > 1e-4);
  let hemi = mix(u_view.ground_color_bias.rgb, u_view.sky_color_intensity.rgb, dot(n, hemi_up) * 0.5 + 0.5);
  let sky_i = max(u_view.sky_color_intensity.w, 0.0);
  let base_hemi_irr = hemi * sky_i;
  let hemi_kd = eval_dielectric_diffuse_kd(f0_dielectric, spec_f90, roughness, metallic, ndotv);
  let screen_ao = select(
    1.0,
    mix(1.0, screen_vis.a, clamp(u_view_skylight.flags.z, 0.0, 1.0)),
    u_view_skylight.flags.y > 0.5 && u_view_skylight.flags.z > 0.0,
  );
  let eff_ao = ao * screen_ao;
  var ambient = base_diff * hemi_kd * base_hemi_irr * eff_ao;
  if (u_view.env_meta.x > 0.0) {
    let ibl_scale = u_view.env_meta.x * max(u_mat.normal_extra.z, 0.0);
    let r_dir = normalize(reflect(-v, n));
    let phi_uv = atan2(r_dir.z, r_dir.x) / (2.0 * PI) + 0.5;
    let theta_uv = acos(clamp(r_dir.y, -1.0, 1.0)) / PI;
    let env_rad = textureSampleLevel(prefilterMap, s_env_cube, vec2<f32>(phi_uv, theta_uv), 0.0).rgb * ibl_scale;
    let env_irr = select(
      base_hemi_irr,
      max(
        vec3<f32>(
          dot(skySh.coeffs[0], vec4<f32>(n, 1.0)),
          dot(skySh.coeffs[1], vec4<f32>(n, 1.0)),
          dot(skySh.coeffs[2], vec4<f32>(n, 1.0)),
        ),
        vec3<f32>(0.0),
      ) * ibl_scale,
      skySh.coeffs[6].w > 0.5,
    );
    ambient = ambient + eval_ibl_multiscatter(base_diff, base, f0_dielectric, spec_f90, roughness, metallic, ndotv, eff_ao, env_rad, env_irr, 1.0);
  } else {
    let sky_irradiance_only = (u_view.view_flags.x & 256u) != 0u;
    if (sky_i > 0.0 && !sky_irradiance_only) {
      let solid_rad = u_view.sky_color_intensity.rgb * sky_i;
      ambient = eval_ibl_multiscatter(base_diff, base, f0_dielectric, spec_f90, roughness, metallic, ndotv, eff_ao, solid_rad, base_hemi_irr, 1.0);
    }
  }
  let lit_raw = (ambient + direct + emissive) * u_view.camera_pos_exposure.w;
  let fogged = select(apply_view_fog(lit_raw, in.world_pos, is_additive), lit_raw, skip_fog);
  let out_rgb = select(fogged, fogged * alpha, is_premul);
  return vec4<f32>(kernel_sanitize_hdr(out_rgb), alpha);
}
`;
}

export function buildForwardDepthPrepassCustomWgsl(
  custom?: ForwardScreenShadowReceiverCustomOptions,
): string {
  const skinned = custom?.skinned === true;
  const extraVec4 = custom?.extraVec4Count ?? 0;
  const matStruct =
    extraVec4 > 0
      ? `struct MaterialUniform {
  albedo: vec4<f32>,
  pbr_params: vec4<f32>,
  emissive_occ: vec4<f32>,
  normal_extra: vec4<f32>,
  uv_xform0: vec4<f32>,
  uv_xform1: vec4<f32>,
  physical0: vec4<f32>,
  physical1: vec4<f32>,
  physical2: vec4<f32>,
  physical3: vec4<f32>,
  clip_control: vec4<f32>,
  clip_planes: array<vec4<f32>, 6>,
  transmission0: vec4<f32>,
  transmission1: vec4<f32>,
  subsurface: vec4<f32>,
  extra: array<vec4<f32>, ${extraVec4}>,
};`
      : `struct MaterialUniform {
  albedo: vec4<f32>,
  pbr_params: vec4<f32>,
  emissive_occ: vec4<f32>,
  normal_extra: vec4<f32>,
  uv_xform0: vec4<f32>,
  uv_xform1: vec4<f32>,
  physical0: vec4<f32>,
  physical1: vec4<f32>,
  physical2: vec4<f32>,
  physical3: vec4<f32>,
  clip_control: vec4<f32>,
  clip_planes: array<vec4<f32>, 6>,
  transmission0: vec4<f32>,
  transmission1: vec4<f32>,
  subsurface: vec4<f32>,
};`;
  const extraGroup1 = custom?.extraGroup1BindingsWgsl ? `\n${custom.extraGroup1BindingsWgsl}` : '';
  const helpers = custom?.helperWgsl ? `${custom.helperWgsl}\n` : '';
  const vsDeform = custom?.vsDeformWgsl ? `\n${custom.vsDeformWgsl}\n` : '';
  return /* wgsl */ `
${KERNEL_STANDARD_VIEW_UNIFORM}
${matStruct}
${KERNEL_SCENE_OBJECT}
@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(1) @binding(0) var<uniform> u_mat: MaterialUniform;
@group(1) @binding(1) var t_albedo: texture_2d<f32>;
@group(1) @binding(2) var s_albedo: sampler;
@group(1) @binding(6) var t_occlusion: texture_2d<f32>;${extraGroup1}
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;${skinned ? '\n@group(2) @binding(4) var<storage, read> s_skin_joints: array<mat4x4<f32>>;' : ''}
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

struct DepthMaskVsOut {
  @invariant @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) world_pos: vec3<f32>,
  @location(2) tint_a: f32,
};

${helpers}${kernelWgslTransformUv('u_mat', 'transform_mat_uv')}
${KERNEL_MATERIAL_CLIP_HELPER}

@vertex
fn vs_depth_masked(
  @location(0) pos: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) tangent: vec4<f32>,${skinned ? KERNEL_SKIN_INPUTS : ''}
  @builtin(instance_index) inst: u32,
) -> DepthMaskVsOut {
  let obj_idx = s_instance_rows[inst];
  let obj = s_objects[obj_idx];${skinned ? KERNEL_SKIN_MATRIX : ''}
  var local_pos = pos;
  var local_n = normal;${vsDeform}
  let wp = ${skinned ? 'skin_mat' : 'obj.world'} * vec4<f32>(local_pos, 1.0);
  var out: DepthMaskVsOut;
  out.pos = u_view.view_proj * wp;
  out.uv = uv;
  out.world_pos = wp.xyz;
  let has_tint = dot(obj.params0, obj.params0) > 1e-6;
  out.tint_a = select(1.0, obj.params0.a, has_tint);
  return out;
}

@fragment
fn fs_depth_masked(in: DepthMaskVsOut) {
  let mat_uv = transform_mat_uv(in.uv);
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), (mat_flags & 16u) != 0u);
  let tex = textureSample(t_albedo, s_albedo, sample_uv);
  let occ_tex_raw = textureSample(t_occlusion, s_albedo, mat_uv);
  let alpha_ch = (mat_flags >> 16u) & 3u;
  let ind_alpha = select(
    select(occ_tex_raw.r, occ_tex_raw.g, alpha_ch == 1u),
    select(occ_tex_raw.b, occ_tex_raw.a, alpha_ch == 3u),
    alpha_ch >= 2u,
  );
  let eff_tex_a = select(tex.a, tex.a * ind_alpha, (mat_flags & 32768u) != 0u);
  let alpha = clamp(eff_tex_a * u_mat.albedo.a * in.tint_a, 0.0, 1.0);
  if ((mat_flags & 2u) != 0u && alpha <= u_mat.pbr_params.z) {
    discard;
  }
  let has_cp0 = dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0;
  let has_cp1 = dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0;
  if (has_cp0 || has_cp1) {
    let c0 = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0;
    let c1 = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w < 0.0;
    let cam_clipped = select(
      select(c0 || c1, c0 && c1, u_view.clip_meta.x > 0.5),
      select(c1, c0, has_cp0),
      !(has_cp0 && has_cp1),
    );
    if (cam_clipped) {
      discard;
    }
  }
  if (clippedByMaterialPlanes(in.world_pos, false)) {
    discard;
  }
}
`;
}

export const WGSL_FORWARD_SCREEN_SHADOW_RECEIVER = buildForwardScreenShadowReceiverWgsl();
