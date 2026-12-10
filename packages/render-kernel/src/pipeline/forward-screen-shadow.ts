// Forward screen-space shadow projection: admission, punctual channel packing,
// clip-space proxy bounds, projection shaders, and screen-shadow receiver WGSL.

import {
  ALPHA_HASH_WGSL,
  GTAO_SLICE_INTEGRAL_WGSL,
  PMREM_ARRAY_SAMPLING_WGSL,
} from '@forgeax/engine-shader';
import type { KernelAssetApi, KernelBindGroupLayoutEntry } from '../contract.js';
import { TEXTURE_FORMAT_DEPTH32_FLOAT } from '../dynamic-texture.js';
import { type KernelError, ok, type Result } from '../errors.js';
import type {
  KernelGraphTextureHandle,
  KernelPipelineTargets,
  KernelRenderGraphBuilderLike,
} from '../graph/types.js';
import type { BindingSetId, BufferId, SamplerId, ShaderProgramId, TextureId } from '../handles.js';
import { kernelMat4Invert, kernelMat4Multiply } from './math.js';
import {
  KERNEL_SSAO_COS_SIN_TURNS_WGSL,
  KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG,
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
import type {
  KernelStandardCameraInput,
  KernelStandardLightInput,
  KernelStandardPipelineFrame,
} from './types.js';

export const FORWARD_DIRECTIONAL_SHADOW_PASS = 'forward-directional-shadow';
export const FORWARD_SHADOW_COLOR_ENTRY = 'fs_forward_sun_shadow';

export function isForwardShadowColorEntry(entry: string | null | undefined): boolean {
  return entry === FORWARD_SHADOW_COLOR_ENTRY;
}

export const FORWARD_SCREEN_SHADOW_CASCADE_COUNT = 4;
export const FORWARD_SCREEN_SHADOW_SPOT_COUNT = 4;
export const FORWARD_SCREEN_SHADOW_MATRIX_FLOATS =
  (FORWARD_SCREEN_SHADOW_CASCADE_COUNT + FORWARD_SCREEN_SHADOW_SPOT_COUNT * 2) * 16;
/** Exact 880-byte authoritative `ScreenToShadow` UBO (`(4 + 4 + 4) * 16 + 28 = 220` floats). */
export const SCREEN_TO_SHADOW_UBO_FLOATS = FORWARD_SCREEN_SHADOW_MATRIX_FLOATS + 28;
export const SCREEN_TO_SHADOW_UBO_BYTES = SCREEN_TO_SHADOW_UBO_FLOATS * 4;

export const FORWARD_SHADOW_AO_SOURCE = {
  off: 0,
  inlineSsao: 1,
  precomputedAo: 2,
} as const;
export type ForwardShadowAoSource =
  (typeof FORWARD_SHADOW_AO_SOURCE)[keyof typeof FORWARD_SHADOW_AO_SOURCE];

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
  /** Local spot shadow tile index in `0..3` (distinct from monolithic global atlas slot). */
  readonly spotAtlasTile: number;
  readonly pointBaseSlot: number;
  /** Local point shadow cube-array layer index in `0..3`. */
  readonly pointAtlasLayer: number;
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

/** UE view-size fade for punctual shadows (`resolution <= 32 -> 0`, `>= 64 -> 1`, quartic root transition). */
export function shadowViewFade(radiusPx: number, kind: 'point' | 'spot'): number {
  const resolution = radiusPx * (kind === 'spot' ? 2.54648 : 1.27324);
  if (resolution <= 32) return 0;
  if (resolution >= 64) return 1;
  const first = (1 / 32) ** 0.25;
  return Math.max(0, (((resolution - 32) / 32) ** 0.25 - first) / (1 - first));
}

export function selectDirectionalDepthCompare(drawFullscreen: boolean): 'always' | 'less-equal' {
  return drawFullscreen ? 'always' : 'less-equal';
}

export function selectDirectionalWriteMask(format: 'r8unorm' | 'rgba8unorm'): number {
  return format === 'r8unorm' ? 0x1 : 0x9;
}

export function selectPunctualDepthCompare(
  volume: 'front' | 'back' | undefined,
): 'always' | 'greater-equal' {
  return volume === 'back' ? 'always' : 'greater-equal';
}

export function selectPunctualCullMode(
  volume: 'front' | 'back' | undefined,
  reflected: boolean,
): 'front' | 'back' | 'none' {
  if (volume === undefined) return 'none';
  return reflected === (volume === 'front') ? 'front' : 'back';
}

export function selectPunctualWriteMask(channel: number): number {
  return 1 << (channel & 3);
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
  readonly spotAtlasTile: number;
  readonly pointBaseSlot: number;
  readonly pointAtlasLayer: number;
}

function disjointPunctualRanges(a: PlanCandidate, b: PlanCandidate): boolean {
  const dx = Math.fround(a.position[0]) - Math.fround(b.position[0]);
  const dy = Math.fround(a.position[1]) - Math.fround(b.position[1]);
  const dz = Math.fround(a.position[2]) - Math.fround(b.position[2]);
  return Math.hypot(dx, dy, dz) > a.radius + b.radius;
}

interface SpotShadowSlotInput {
  readonly lightIndex: number;
  readonly slot: number;
  readonly tile?: number | undefined;
  readonly lightViewProj?: Float32Array | undefined;
}

interface PointShadowSlotInput {
  readonly lightIndex: number;
  readonly baseSlot: number;
  readonly layer?: number | undefined;
}

function isSpotCandidateVisible(
  position: readonly [number, number, number],
  range: number,
  svp: Float32Array | undefined,
  worldToClip: Float32Array,
  shadowToWorld: Float32Array,
  spotVolume: Float32Array,
  corners: Float64Array,
  width: number,
  height: number,
): boolean {
  if (svp !== undefined && kernelMat4Invert(svp, shadowToWorld)) {
    kernelMat4Multiply(worldToClip, shadowToWorld, spotVolume);
    return computeSpotShadowBounds(spotVolume, corners, width, height) !== undefined;
  }
  return computePointShadowBounds(position, range, worldToClip, width, height) !== undefined;
}

function computeCandidateRadius(range: number): number {
  const invRangeSq = range > 0 && Number.isFinite(range) ? Math.fround(1 / (range * range)) : 0;
  return invRangeSq > 0 && Number.isFinite(invRangeSq)
    ? Math.sqrt(1 / invRangeSq) * 1.0001
    : Number.POSITIVE_INFINITY;
}

function packPunctualCandidatesIntoChannels(
  candidates: PlanCandidate[],
  lightCount: number,
  directional: boolean,
  ambientOcclusion: boolean,
  hadShadowedLocal: boolean,
): ForwardPunctualShadowPlan {
  candidates.sort(
    (a, b) => Number(a.entity ?? a.slot) - Number(b.entity ?? b.slot) || a.slot - b.slot,
  );
  const maxChannels = Math.max(0, 4 - Number(directional) - Number(ambientOcclusion));
  const buckets: PlanCandidate[][] = Array.from({ length: maxChannels }, () => []);
  const channelsBySlot = new Uint8Array(lightCount);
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
      spotAtlasTile: candidate.spotAtlasTile,
      pointBaseSlot: candidate.pointBaseSlot,
      pointAtlasLayer: candidate.pointAtlasLayer,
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

export function planForwardPunctualShadows(params: {
  readonly lights: readonly KernelStandardLightInput[];
  readonly camera: KernelStandardCameraInput;
  readonly width: number;
  readonly height: number;
  readonly directional: boolean;
  readonly ambientOcclusion: boolean;
  readonly viewFade: boolean;
  readonly spotShadowSlots: readonly SpotShadowSlotInput[];
  readonly spotVps: readonly Float32Array[];
  readonly pointShadows: readonly PointShadowSlotInput[];
  readonly lightEntities?: readonly (number | undefined)[] | undefined;
}): ForwardPunctualShadowPlan {
  const { lights, camera, width, height, directional, ambientOcclusion, viewFade } = params;
  const spotEntryByLight = new Map<
    number,
    { readonly slot: number; readonly tile: number; readonly vp: Float32Array | undefined }
  >();
  for (let i = 0; i < params.spotShadowSlots.length; i++) {
    const s = params.spotShadowSlots[i] as SpotShadowSlotInput;
    const tile = s.tile ?? i;
    spotEntryByLight.set(s.lightIndex, {
      slot: s.slot,
      tile,
      vp: s.lightViewProj ?? params.spotVps[s.slot] ?? params.spotVps[tile],
    });
  }
  const pointEntryByLight = new Map<
    number,
    { readonly baseSlot: number; readonly layer: number }
  >();
  for (let i = 0; i < params.pointShadows.length; i++) {
    const p = params.pointShadows[i] as PointShadowSlotInput;
    pointEntryByLight.set(p.lightIndex, { baseSlot: p.baseSlot, layer: p.layer ?? i });
  }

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
    const spotEntry = light.kind === 'spot' ? spotEntryByLight.get(slot) : undefined;
    const pointEntry = light.kind === 'point' ? pointEntryByLight.get(slot) : undefined;

    if (light.kind === 'point') {
      if (computePointShadowBounds(position, range, worldToClip, width, height) === undefined) {
        continue;
      }
      if (pointEntry === undefined || pointEntry.layer < 0 || pointEntry.layer >= 4) {
        return { kind: 'raw', reason: 'channel-overflow' };
      }
    } else {
      if (spotEntry === undefined || spotEntry.tile < 0 || spotEntry.tile >= 4) {
        if (computePointShadowBounds(position, range, worldToClip, width, height) === undefined) {
          continue;
        }
        return { kind: 'raw', reason: 'channel-overflow' };
      }
      if (
        !isSpotCandidateVisible(
          position,
          range,
          spotEntry.vp,
          worldToClip,
          shadowToWorld,
          spotVolume,
          corners,
          width,
          height,
        )
      ) {
        continue;
      }
    }

    const fade = viewFade ? computeLightViewFade(light, camera, width, height) : 1;
    if (viewFade && fade * shadowIntensity <= 1 / 256) continue;

    candidates.push({
      slot,
      entity: params.lightEntities?.[slot],
      kind: light.kind,
      position,
      radius: computeCandidateRadius(range),
      fade,
      shadowFilter: light.shadowFilter ?? 6,
      shadowIntensity,
      spotSlot: spotEntry?.slot ?? -1,
      spotAtlasTile: spotEntry?.tile ?? -1,
      pointBaseSlot: pointEntry?.baseSlot ?? -1,
      pointAtlasLayer: pointEntry?.layer ?? -1,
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
  return packPunctualCandidatesIntoChannels(
    candidates,
    lights.length,
    directional,
    ambientOcclusion,
    hadShadowedLocal,
  );
}

// ---------------------------------------------------------------------------
// Authoritative Route A Admission (`9f09ae2490~1:forward-shadow-admission.ts`)
// ---------------------------------------------------------------------------

export interface ForwardOtherScreenInputs {
  readonly forwardCapsuleShadows?: boolean | undefined;
  readonly projectedDecalCount?: number | undefined;
  /** Admitted Deferred SSR (`ssr.status === 'admitted'`). Inline Forward SSR does NOT disqualify Route A. */
  readonly deferredSsrAdmitted?: boolean | undefined;
  readonly sceneDataBindingCount?: number | undefined;
}

/**
 * The projected receiver reserves the existing Forward screen texture carrier (`@binding(29)`).
 * AO (`gtao`/`ssao`) and `inlineSsr` do NOT disqualify Route A — AO fuses into channel A.
 */
export function hasOtherForwardScreenInput(input: ForwardOtherScreenInputs): boolean {
  return (
    input.forwardCapsuleShadows === true ||
    (input.projectedDecalCount ?? 0) > 0 ||
    input.deferredSsrAdmitted === true ||
    (input.sceneDataBindingCount ?? 0) > 0
  );
}

export interface ForwardShadowAdmissionInput extends ForwardOtherScreenInputs {
  readonly renderPath: 'forward' | 'deferred';
  readonly directOutput?: boolean | undefined;
  readonly forwardPrepass?: boolean | undefined;
  readonly width: number;
  readonly height: number;
  readonly display?: boolean | undefined;
  readonly clearOnly?: boolean | undefined;
  readonly opaqueLane?: 'forward' | 'deferred' | undefined;
  readonly storageBuffer: boolean;
  readonly sampleCount: 1 | 4;
  readonly resolvedDepthReady?: boolean | undefined;
  readonly programAvailable?: boolean | undefined;
  readonly coverage: boolean;
  readonly materialSceneDepth?: boolean | undefined;
  readonly unfoggedOpaque?: boolean | undefined;
  readonly water?: boolean | undefined;
  readonly transmissionActiveCount?: number | undefined;
  readonly directionalShadow: boolean;
  readonly forwardContactShadows?: boolean | undefined;
  readonly customShadowViewProjection?: boolean | undefined;
  readonly shadowBiasMode?: number | undefined;
  readonly hasTerrainReceivers?: boolean | undefined;
  readonly pointCount: number;
  readonly spotCount: number;
  readonly ambientOcclusion?: boolean | undefined;
  /** False when AO execution/capability is unavailable (`CAP-P1-8`), returning `{ mode: 'raw', reason: 'capability' }`. */
  readonly aoAvailable?: boolean | undefined;
  /** Inline Forward SSR does NOT disqualify Route A. */
  readonly inlineSsr?: boolean | undefined;
  readonly gatherSpot?: boolean | undefined;
  readonly viewFade?: boolean | undefined;
  readonly clusteredLightingAvailable?: boolean | undefined;
  readonly hasUniformShadowParams?: boolean | undefined;
  readonly punctualPlan?: ForwardPunctualShadowPlan | undefined;
}

function checkForwardShadowPreconditions(
  input: ForwardShadowAdmissionInput,
): Extract<ForwardShadowAdmission, { mode: 'raw' }> | undefined {
  if (input.renderPath !== 'forward') return { mode: 'raw', reason: 'view' };
  if (input.directOutput === true) return { mode: 'raw', reason: 'forward-direct-output' };
  if (input.forwardPrepass === false) return { mode: 'raw', reason: 'forward-prepass-disabled' };
  if (
    !input.directionalShadow &&
    input.pointCount === 0 &&
    input.spotCount === 0 &&
    input.forwardContactShadows !== true &&
    input.viewFade !== true
  ) {
    return { mode: 'raw', reason: 'no-shadow-lights' };
  }
  if (input.display === false || input.clearOnly === true || input.opaqueLane === 'deferred') {
    return { mode: 'raw', reason: 'view' };
  }
  if (
    !input.storageBuffer ||
    (input.sampleCount > 1 && input.resolvedDepthReady !== true) ||
    input.programAvailable === false
  ) {
    return { mode: 'raw', reason: 'capability' };
  }
  return undefined;
}

function checkForwardShadowCompatibility(
  input: ForwardShadowAdmissionInput,
): Extract<ForwardShadowAdmission, { mode: 'raw' }> | undefined {
  if (
    !input.coverage ||
    input.materialSceneDepth === true ||
    input.unfoggedOpaque === true ||
    input.water === true ||
    (input.transmissionActiveCount ?? 0) > 0
  ) {
    return { mode: 'raw', reason: 'coverage' };
  }
  if (
    input.directionalShadow &&
    (input.customShadowViewProjection === true ||
      input.shadowBiasMode === 1 ||
      input.hasTerrainReceivers === true)
  ) {
    return { mode: 'raw', reason: 'shadow-family' };
  }
  if (hasOtherForwardScreenInput(input)) {
    return { mode: 'raw', reason: 'screen-inputs' };
  }
  if (input.ambientOcclusion === true && input.aoAvailable === false) {
    return { mode: 'raw', reason: 'capability' };
  }
  return undefined;
}

function buildAdmissionViewFields(input: ForwardShadowAdmissionInput) {
  return {
    width: Math.max(1, input.width | 0),
    height: Math.max(1, input.height | 0),
    ...(input.forwardContactShadows === true ? { contact: true as const } : {}),
    ...(input.ambientOcclusion === true ? { ambientOcclusion: true as const } : {}),
    ...(input.gatherSpot === true ? { gatherSpot: true as const } : {}),
    ...(input.viewFade === true ? { viewFade: true as const } : {}),
  };
}

function resolveEmptyPunctualAdmission(
  directional: boolean,
  clusteredAvailable: boolean,
  hadShadowedLocal: boolean,
  viewFields: ReturnType<typeof buildAdmissionViewFields>,
): ForwardShadowAdmission {
  if (directional) {
    return {
      mode: 'screen',
      format: viewFields.ambientOcclusion ? 'rgba8unorm' : 'r8unorm',
      ...viewFields,
    };
  }
  if (viewFields.viewFade && clusteredAvailable && hadShadowedLocal) {
    return { mode: 'screen', format: 'rgba8unorm', directional: false, ...viewFields };
  }
  return { mode: 'raw', reason: 'no-shadow-lights' };
}

function resolveProjectedPunctualAdmission(
  input: ForwardShadowAdmissionInput,
  directional: boolean,
  plan: ForwardPunctualPlanResult,
  clusteredAvailable: boolean,
  viewFields: ReturnType<typeof buildAdmissionViewFields>,
): ForwardShadowAdmission {
  if (!clusteredAvailable) return { mode: 'raw', reason: 'capability' };
  if ((plan.point && input.pointCount === 0) || (plan.spot && input.spotCount === 0)) {
    return { mode: 'raw', reason: 'shadow-family' };
  }
  const hasUniformShadowParams = input.hasUniformShadowParams !== false;
  if (plan.point && !hasUniformShadowParams) return { mode: 'raw', reason: 'shadow-family' };
  const spot: false | 'uniform' | 'compact' = plan.spot
    ? hasUniformShadowParams
      ? 'uniform'
      : 'compact'
    : false;
  return {
    mode: 'screen',
    format: 'rgba8unorm',
    ...(!directional ? { directional: false as const } : {}),
    ...viewFields,
    punctual: { point: plan.point, spot },
  };
}

/**
 * Authoritative Route A (`forward-directional-shadow`) admission gate matching
 * `9f09ae2490~1:packages/render/src/pipeline/forward-shadow-admission.ts`.
 */
export function resolveForwardShadowAdmission(
  input: ForwardShadowAdmissionInput,
): ForwardShadowAdmission {
  const pre = checkForwardShadowPreconditions(input);
  if (pre !== undefined) return pre;
  const compat = checkForwardShadowCompatibility(input);
  if (compat !== undefined) return compat;

  const directional = input.directionalShadow || input.forwardContactShadows === true;
  const viewFields = buildAdmissionViewFields(input);
  const plan = input.punctualPlan;
  if (plan?.kind === 'raw') return { mode: 'raw', reason: plan.reason };

  const clusteredAvailable = input.clusteredLightingAvailable !== false && input.storageBuffer;
  if (plan === undefined || plan.lights.length === 0) {
    return resolveEmptyPunctualAdmission(
      directional,
      clusteredAvailable,
      plan?.hadShadowedLocal === true,
      viewFields,
    );
  }
  return resolveProjectedPunctualAdmission(
    input,
    directional,
    plan,
    clusteredAvailable,
    viewFields,
  );
}

export function inspectForwardShadow(
  admission: ForwardShadowAdmission,
  plan?: ForwardPunctualShadowPlan | undefined,
): ForwardShadowInspection {
  if (admission.mode === 'raw') return admission;
  const { punctual, ...mask } = admission;
  const directional = admission.directional !== false;
  if (punctual === undefined || plan === undefined) {
    return { ...mask, projectedLights: Number(directional) };
  }
  if (plan.kind === 'raw') return { mode: 'raw', reason: plan.reason };
  return {
    ...mask,
    projectedLights: Number(directional) + plan.lights.length,
    punctual: {
      ...punctual,
      channelCount: plan.channelCount,
      lights: plan.lights.map((l) => ({
        slot: l.slot,
        ...(l.entity === undefined ? {} : { entity: l.entity }),
        kind: l.kind,
        channel: l.channel,
        ...(l.fade === 1 ? {} : { fade: l.fade }),
      })),
    },
  };
}

// ---------------------------------------------------------------------------
// Exact 880-byte `ScreenToShadow` UBO Packer (`9f09ae2490~1:forward-directional-shadow.ts`)
// ---------------------------------------------------------------------------

/** Transforms column-major clip-space rows x,y into shadow UV space `[0, 1]` (Y-down). */
export function mapClipToShadowUv(matrix: Float32Array, offset = 0): void {
  for (let i = 0; i < 16; i += 4) {
    const w = matrix[offset + i + 3] ?? 0;
    matrix[offset + i] = ((matrix[offset + i] ?? 0) + w) * 0.5;
    matrix[offset + i + 1] = (w - (matrix[offset + i + 1] ?? 0)) * 0.5;
  }
}

/**
 * Reverse-Z NDC clip depth for positive view distance `distance`.
 * Works identically for finite Reverse-Z perspective, infinite Reverse-Z perspective (`p10 = 0, p14 = near`),
 * and Reverse-Z orthographic projections without `Infinity / Infinity = NaN`.
 */
export function computeReverseZClipDepth(projection: ArrayLike<number>, distance: number): number {
  const z = (projection[14] ?? 0) - distance * (projection[10] ?? 0);
  const w = (projection[15] ?? 0) - distance * (projection[11] ?? 0);
  if (!(w > 0) || !Number.isFinite(z) || !Number.isFinite(w)) return 0;
  return Math.max(0, Math.min(1, z / w));
}

/** Reverse-Z viewport `minDepth` for directional depth-bounds culling (`max(0, clipSplits[cascadeCount - 1] - 1e-5)`). */
export function computeForwardShadowFarDepth(
  clipSplits: ArrayLike<number>,
  cascadeCount: number,
): number {
  if (cascadeCount <= 0) return 0;
  const last = clipSplits[Math.min(cascadeCount, FORWARD_SCREEN_SHADOW_CASCADE_COUNT) - 1] ?? 0;
  return last < 0 ? 0 : Math.max(0, last - 1e-5);
}

export interface ScreenToShadowCascadeInput {
  readonly lightViewProj: readonly Float32Array[];
  /** Per-cascade `[distance, texelWorld, depthSpan, pad]` (4 floats per cascade). */
  readonly splitPlanes: ArrayLike<number>;
  readonly cascadeCount: number;
  readonly cascadeBlend: number;
}

export interface ScreenToShadowSpotInput {
  /** Local spot shadow atlas tile in `0..3` (NOT monolithic global atlas slot). */
  readonly shadowAtlasTile: number;
  readonly lightViewProj: Float32Array;
  readonly authoredShadowMatrix?: boolean | undefined;
}

export interface ScreenToShadowPackInput {
  readonly projection: ArrayLike<number>;
  readonly worldToClip: Float32Array;
  readonly clipToWorld?: Float32Array | undefined;
  readonly cascades?: ScreenToShadowCascadeInput | undefined;
  readonly spots?: readonly ScreenToShadowSpotInput[] | undefined;
  readonly sunSize: number;
  readonly spotSize: number;
  readonly spotFades?:
    | readonly { readonly shadowAtlasTile: number; readonly fade: number }[]
    | undefined;
  readonly pointFades?:
    | readonly { readonly shadowAtlasLayer: number; readonly fade: number }[]
    | undefined;
  readonly hasDirectional: boolean;
  readonly hasContact: boolean;
  readonly temporalFrameIndex: number;
  readonly aoSource: ForwardShadowAoSource;
}

function packScreenToShadowCascades(
  outF32: Float32Array,
  projection: ArrayLike<number>,
  clipToWorld: Float32Array,
  cascades: ScreenToShadowCascadeInput | undefined,
  matScratch: Float32Array,
): void {
  if (cascades === undefined) return;
  const axialDepth =
    (projection[2] ?? 0) === 0 &&
    (projection[3] ?? 0) === 0 &&
    (projection[6] ?? 0) === 0 &&
    (projection[7] ?? 0) === 0;
  const blend = cascades.cascadeBlend;
  const count = Math.min(cascades.lightViewProj.length, FORWARD_SCREEN_SHADOW_CASCADE_COUNT);
  for (let i = 0; i < count; i++) {
    const lvp = cascades.lightViewProj[i];
    if (lvp === undefined) continue;
    kernelMat4Multiply(lvp, clipToWorld, matScratch);
    mapClipToShadowUv(matScratch, 0);
    outF32.set(matScratch, i * 16);
    const spOff = i * 4;
    const distance = cascades.splitPlanes[spOff] ?? 0;
    const texelWorld = cascades.splitPlanes[spOff + 1] ?? 0;
    const depthSpan = cascades.splitPlanes[spOff + 2] ?? 0;
    outF32[FORWARD_SCREEN_SHADOW_MATRIX_FLOATS + i] =
      1 / Math.max(1e-5, (0.5 * texelWorld) / Math.max(depthSpan, 1e-5));
    if (!axialDepth) continue;
    outF32[FORWARD_SCREEN_SHADOW_MATRIX_FLOATS + 4 + i] = computeReverseZClipDepth(
      projection,
      distance,
    );
    outF32[FORWARD_SCREEN_SHADOW_MATRIX_FLOATS + 8 + i] = computeReverseZClipDepth(
      projection,
      distance * (1 - blend),
    );
  }
}

function packScreenToShadowSpots(
  outF32: Float32Array,
  worldToClip: Float32Array,
  clipToWorld: Float32Array,
  spots: readonly ScreenToShadowSpotInput[] | undefined,
  matScratch: Float32Array,
  invScratch: Float32Array,
): void {
  if (spots === undefined) return;
  for (let i = 0; i < spots.length; i++) {
    const spot = spots[i];
    if (spot === undefined) continue;
    const tile = spot.shadowAtlasTile;
    if (tile < 0 || tile >= FORWARD_SCREEN_SHADOW_SPOT_COUNT) continue;
    kernelMat4Multiply(spot.lightViewProj, clipToWorld, matScratch);
    mapClipToShadowUv(matScratch, 0);
    outF32.set(matScratch, (FORWARD_SCREEN_SHADOW_CASCADE_COUNT + tile) * 16);
    if (spot.authoredShadowMatrix !== true && kernelMat4Invert(spot.lightViewProj, invScratch)) {
      kernelMat4Multiply(worldToClip, invScratch, matScratch);
      outF32.set(
        matScratch,
        (FORWARD_SCREEN_SHADOW_CASCADE_COUNT + FORWARD_SCREEN_SHADOW_SPOT_COUNT + tile) * 16,
      );
    }
  }
}

const packUboClipToWorldScratch = new Float32Array(16);
const packUboMatScratch = new Float32Array(16);
const packUboInvScratch = new Float32Array(16);

/**
 * Packs the exact 880-byte (`220` float) authoritative `ScreenToShadow` UBO:
 * - `0..63`: `cascade[4]`
 * - `64..127`: `spot[4]` (indexed by `spot.shadowAtlasTile` `0..3`)
 * - `128..191`: `spotVolume[4]` (indexed by `spot.shadowAtlasTile` `0..3`)
 * - `192..195`: `transition`
 * - `196..199`: `clipSplits` (`-1` when oblique or inactive)
 * - `200..203`: `clipBlendStarts` (`-1` when oblique or inactive)
 * - `204..207`: `atlas` (`[sunSize, 1/sunSize, spotSize, 1/spotSize]`)
 * - `208..211`: `spotFade[0..3]` (default `1.0`, indexed by `shadowAtlasTile`)
 * - `212..215`: `pointFade[0..3]` (default `1.0`, indexed by `shadowAtlasLayer`)
 * - `216..219`: `effects` (`[hasDirectional, hasContact, temporalFrame % 64, aoSource]`)
 */
export function packScreenToShadowUbo(
  outF32: Float32Array,
  input: ScreenToShadowPackInput,
): Float32Array {
  let clipToWorld = input.clipToWorld;
  if (clipToWorld === undefined) {
    if (!kernelMat4Invert(input.worldToClip, packUboClipToWorldScratch)) {
      packUboClipToWorldScratch.fill(0);
      packUboClipToWorldScratch[0] = 1;
      packUboClipToWorldScratch[5] = 1;
      packUboClipToWorldScratch[10] = 1;
      packUboClipToWorldScratch[15] = 1;
    }
    clipToWorld = packUboClipToWorldScratch;
  }

  outF32.fill(0, 0, SCREEN_TO_SHADOW_UBO_FLOATS);
  outF32.fill(
    -1,
    FORWARD_SCREEN_SHADOW_MATRIX_FLOATS + 4,
    FORWARD_SCREEN_SHADOW_MATRIX_FLOATS + 12,
  );
  outF32.fill(
    1,
    FORWARD_SCREEN_SHADOW_MATRIX_FLOATS + 16,
    FORWARD_SCREEN_SHADOW_MATRIX_FLOATS + 24,
  );

  const safeSun = Math.max(1, input.sunSize);
  const safeSpot = Math.max(1, input.spotSize);
  outF32[FORWARD_SCREEN_SHADOW_MATRIX_FLOATS + 12] = safeSun;
  outF32[FORWARD_SCREEN_SHADOW_MATRIX_FLOATS + 13] = 1 / safeSun;
  outF32[FORWARD_SCREEN_SHADOW_MATRIX_FLOATS + 14] = safeSpot;
  outF32[FORWARD_SCREEN_SHADOW_MATRIX_FLOATS + 15] = 1 / safeSpot;

  packScreenToShadowCascades(
    outF32,
    input.projection,
    clipToWorld,
    input.cascades,
    packUboMatScratch,
  );
  packScreenToShadowSpots(
    outF32,
    input.worldToClip,
    clipToWorld,
    input.spots,
    packUboMatScratch,
    packUboInvScratch,
  );

  if (input.spotFades !== undefined) {
    for (const item of input.spotFades) {
      if (item.shadowAtlasTile >= 0 && item.shadowAtlasTile < FORWARD_SCREEN_SHADOW_SPOT_COUNT) {
        outF32[FORWARD_SCREEN_SHADOW_MATRIX_FLOATS + 16 + item.shadowAtlasTile] = item.fade;
      }
    }
  }
  if (input.pointFades !== undefined) {
    for (const item of input.pointFades) {
      if (item.shadowAtlasLayer >= 0 && item.shadowAtlasLayer < 4) {
        outF32[FORWARD_SCREEN_SHADOW_MATRIX_FLOATS + 20 + item.shadowAtlasLayer] = item.fade;
      }
    }
  }

  const effectsOffset = FORWARD_SCREEN_SHADOW_MATRIX_FLOATS + 24;
  outF32[effectsOffset] = input.hasDirectional ? 1 : 0;
  outF32[effectsOffset + 1] = input.hasContact ? 1 : 0;
  outF32[effectsOffset + 2] = (((input.temporalFrameIndex | 0) % 64) + 64) % 64;
  outF32[effectsOffset + 3] = input.aoSource;
  return outF32;
}

/** Zero-allocation per-view packer for the 880-byte `ScreenToShadow` UBO and spot volume bounds. */
export class ScreenToShadowPacker {
  readonly payload = new Float32Array(SCREEN_TO_SHADOW_UBO_FLOATS);
  readonly bytes = new Uint8Array(this.payload.buffer);
  readonly clipSplits = this.payload.subarray(
    FORWARD_SCREEN_SHADOW_MATRIX_FLOATS + 4,
    FORWARD_SCREEN_SHADOW_MATRIX_FLOATS + 8,
  );
  readonly spotVolumes: readonly Float32Array[] = Array.from(
    { length: FORWARD_SCREEN_SHADOW_SPOT_COUNT },
    (_, i) =>
      this.payload.subarray(
        (FORWARD_SCREEN_SHADOW_CASCADE_COUNT + FORWARD_SCREEN_SHADOW_SPOT_COUNT + i) * 16,
        (FORWARD_SCREEN_SHADOW_CASCADE_COUNT + FORWARD_SCREEN_SHADOW_SPOT_COUNT + i + 1) * 16,
      ),
  );

  update(input: ScreenToShadowPackInput): Float32Array {
    return packScreenToShadowUbo(this.payload, input);
  }

  farDepth(cascadeCount: number): number {
    return computeForwardShadowFarDepth(this.clipSplits, cascadeCount);
  }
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
const WGSL_CLIP_PLANES_GUARD = /* wgsl */ `  let has_cp0 = dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0;
  let has_cp1 = dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0;
  if (has_cp0 || has_cp1) {
    let c0 = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0;
    let c1 = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w < 0.0;
    let cam_clipped = select(select(c0 || c1, c0 && c1, u_view.clip_meta.x > 0.5), select(c1, c0, has_cp0), !(has_cp0 && has_cp1));
    if (cam_clipped) { discard; }
  }
  if (clippedByMaterialPlanes(in.world_pos, false)) { discard; }`;

const WGSL_SPHERE_PROXY_TABLES = /* wgsl */ `const PHI: f32 = 1.618034;
const SPHERE_PROXY = array<vec3<f32>, 12>(
  vec3<f32>(-1.0, PHI, 0.0), vec3<f32>(1.0, PHI, 0.0), vec3<f32>(-1.0, -PHI, 0.0), vec3<f32>(1.0, -PHI, 0.0),
  vec3<f32>(0.0, -1.0, PHI), vec3<f32>(0.0, 1.0, PHI), vec3<f32>(0.0, -1.0, -PHI), vec3<f32>(0.0, 1.0, -PHI),
  vec3<f32>(PHI, 0.0, -1.0), vec3<f32>(PHI, 0.0, 1.0), vec3<f32>(-PHI, 0.0, -1.0), vec3<f32>(-PHI, 0.0, 1.0),
);
const SPHERE_PROXY_TRIANGLES = array<u32, 60>(
  0u,11u,5u, 0u,5u,1u, 0u,1u,7u, 0u,7u,10u, 0u,10u,11u, 1u,5u,9u, 5u,11u,4u, 11u,10u,2u, 10u,7u,6u, 7u,1u,8u,
  3u,9u,4u, 3u,4u,2u, 3u,2u,6u, 3u,6u,8u, 3u,8u,9u, 4u,9u,5u, 2u,4u,11u, 6u,2u,10u, 8u,6u,7u, 9u,8u,1u,
);`;

function buildForwardMaterialStructWgsl(extraVec4: number): string {
  const extraField = extraVec4 > 0 ? `\n  extra: array<vec4<f32>, ${extraVec4}>,` : '';
  return `struct MaterialUniform {
  albedo: vec4<f32>, pbr_params: vec4<f32>, emissive_occ: vec4<f32>, normal_extra: vec4<f32>,
  uv_xform0: vec4<f32>, uv_xform1: vec4<f32>,
  physical0: vec4<f32>, physical1: vec4<f32>, physical2: vec4<f32>, physical3: vec4<f32>,
  clip_control: vec4<f32>, clip_planes: array<vec4<f32>, 6>,
  transmission0: vec4<f32>, transmission1: vec4<f32>, subsurface: vec4<f32>,${extraField}
};`;
}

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
  @location(2) @interpolate(flat) tint_a: f32,
  @location(3) local_pos: vec3<f32>,
  @location(4) @interpolate(flat) lod_fade: f32,
  @location(5) v_alpha: f32,
};

${kernelWgslTransformUv('u_mat', 'transform_mat_uv')}
${KERNEL_MATERIAL_CLIP_HELPER}
${ALPHA_HASH_WGSL}
${KERNEL_WGSL_LOD_COVERAGE}

@vertex
fn vs_depth_masked(
  @location(0) pos: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) tangent: vec4<f32>,${skinned ? KERNEL_SKIN_INPUTS : ''}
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
  let has_tint = obj.params0.w > 0.0;
  out.tint_a = select(1.0, obj.params0.a, has_tint);
  out.lod_fade = obj.params1.x;
  let has_vcolor = tangent.w > 1.5;
  out.v_alpha = select(1.0, select(1.0, clamp(tangent.w - 3.0, 0.0, 1.0), tangent.w >= 2.5), has_vcolor);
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
  let v_a = select(1.0, in.v_alpha, (mat_flags & 32u) != 0u);
  let alpha = clamp(eff_tex_a * u_mat.albedo.a * in.tint_a * v_a, 0.0, 1.0);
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
${WGSL_CLIP_PLANES_GUARD}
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
    return select(vec3<f32>(0.0, 0.0, 1.0), normalize(to_cam), dot(to_cam, to_cam) > 1e-12);
  }
  let n_raw = cross(dy * inverseSqrt(dy2), dx * inverseSqrt(dx2));
  let to_cam = u_view.camera_pos_exposure.xyz - p_c;
  if (dot(n_raw, n_raw) <= 1e-12) {
    return select(vec3<f32>(0.0, 0.0, 1.0), normalize(to_cam), dot(to_cam, to_cam) > 1e-12);
  }
  let n = normalize(n_raw);
  return select(n, -n, dot(n, to_cam) < 0.0);
}

fn proj_linear_depth(d: f32, near: f32, far: f32, is_ortho: bool) -> f32 {
  if (is_ortho) { return far - d * (far - near); }
  return near / max(d + (1.0 - d) * (near / far), 1e-7);
}

fn proj_contact_shadow(origin_px: vec2<i32>, idims: vec2<i32>, dims: vec2<f32>, d_c: f32, pos_c: vec3<f32>, n: vec3<f32>) -> f32 {
  let near = max(u_proj.cs_proj_meta.x, 1e-4);
  let far = max(u_proj.cs_proj_meta.y, near + 0.1);
  let is_ortho = u_proj.cs_proj_meta.z > 0.5;
  let to_light = normalize(u_proj.cs_light_dir_len.xyz);
  let ray_len = u_proj.cs_light_dir_len.w;
  if (dot(n, to_light) <= 0.001 || ray_len <= 0.0) { return 1.0; }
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
  if (pixel_span < 1.5) { return 1.0; }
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
    if (uv.x < 0.0 || uv.x >= 1.0 || uv.y < 0.0 || uv.y >= 1.0) { break; }
    let px = clamp(vec2<i32>(uv * dims), vec2<i32>(0), idims - vec2<i32>(1));
    if (all(px == origin_px)) { continue; }
    let scene_d = textureLoad(t_scene_depth, px, 0);
    if (scene_d <= 0.0) { continue; }
    let ray_dist = select(clip.w, proj_linear_depth(ndc.z, near, far, true), is_ortho);
    let diff = ray_dist - proj_linear_depth(scene_d, near, far, is_ortho);
    if (diff > min_delta && diff < thickness) { return 0.0; }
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
  if (raw_screen_rad_px < 1.0) { return 1.0; }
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
  if (n_len < 1e-6) { return 1.0; }
  let n = raw_n / n_len;
  let thickness = max(0.05, select(1.5, u_proj.ao_params.y, u_proj.ao_params.y > 0.0));
  let intensity = clamp(u_proj.ao_params.z, 0.0, 2.0);
  let bias = max(0.005, u_proj.ao_params.w);
  let sample_count = clamp(i32(u_proj.effects.z + 0.5), 4, 16);
  let noise = fract(52.9829189 * fract(dot(vec2<f32>(px) + 0.5, vec2<f32>(0.06711056, 0.00583715))));
  var occ = 0.0;
  for (var i: i32 = 0; i < sample_count; i = i + 1) {
    let fi = (f32(i) + 0.5) / f32(sample_count);
    let r_px = 1.0 + (screen_rad_px - 1.0) * sqrt(fi);
    let suv = uv0 + ssao_cos_sin_turns(noise + f32(i) * 0.38196601) * r_px * inv_dims;
    if (any(suv < vec2<f32>(0.0)) || any(suv >= vec2<f32>(1.0))) { continue; }
    let spx = clamp(vec2<i32>(suv * dims_f), vec2<i32>(0), dims - vec2<i32>(1));
    if (all(spx == px)) { continue; }
    let sd = textureLoad(t_scene_depth, spx, 0);
    if (sd <= 0.0) { continue; }
    let sp = proj_reconstruct_view_pos((vec2<f32>(spx) + 0.5) * inv_dims, sd);
    let diff = sp - p0;
    let dist = length(diff);
    if (dist > 1e-4 && dist < radius && abs(diff.z) < thickness) {
      let falloff = 1.0 - (dist / radius);
      occ = occ + max(dot(n, diff / dist) - bias, 0.0) * falloff * falloff;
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
  let s_slot = spot_shadow_for(slot);
  let tile = select(min(max(light.flags_meta.z, 1u) - 1u, 3u), u32(s_slot) & 3u, s_slot >= 0);
  let shadow_clip = vec4<f32>(
    f32(corner & 1u) * 2.0 - 1.0,
    f32((corner >> 1u) & 1u) * 2.0 - 1.0,
    f32(corner >> 2u),
    1.0,
  );
  let clip = u_proj.spot_volume[tile] * shadow_clip;
  return PunctualProjectionVertex(clip, slot);
}

${WGSL_SPHERE_PROXY_TABLES}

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
    face = select(1u, 0u, d.x >= 0.0);
    z_eye = abs(d.x);
    ndc_xy = vec2<f32>(select(-d.z, d.z, d.x >= 0.0), d.y) / z_eye;
  } else if (ad.y >= ad.x && ad.y >= ad.z) {
    face = select(3u, 2u, d.y >= 0.0);
    z_eye = abs(d.y);
    ndc_xy = vec2<f32>(d.x, select(-d.z, d.z, d.y >= 0.0)) / z_eye;
  } else {
    face = select(5u, 4u, d.z >= 0.0);
    z_eye = abs(d.z);
    ndc_xy = vec2<f32>(select(d.x, -d.x, d.z >= 0.0), d.y) / z_eye;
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

struct PunctualReceiver {
  px: vec2<i32>,
  idims: vec2<i32>,
  dims: vec2<f32>,
  depth: f32,
  position: vec3<f32>,
  covered: bool,
};

fn proj_punctual_receiver(in: PunctualProjectionVertex, light: SceneLightGpu) -> PunctualReceiver {
  let idims = vec2<i32>(textureDimensions(t_scene_depth, 0));
  let dims = max(vec2<f32>(idims), vec2<f32>(1.0));
  let px = clamp(vec2<i32>(in.position.xy), vec2<i32>(0), idims - vec2<i32>(1));
  let depth = textureLoad(t_scene_depth, px, 0);
  if (depth <= 0.0) {
    return PunctualReceiver(px, idims, dims, 0.0, vec3<f32>(0.0), false);
  }
  let world_pos = proj_world_pos(px, dims, depth);
  let to_l = light.position_range.xyz - world_pos;
  let rng = light.position_range.w;
  let in_range = !(rng > 0.0 && dot(to_l, to_l) >= rng * rng);
  return PunctualReceiver(px, idims, dims, depth, world_pos, in_range);
}

fn proj_spot_receiver(in: PunctualProjectionVertex, light: SceneLightGpu) -> PunctualReceiver {
  var receiver = proj_punctual_receiver(in, light);
  if (!receiver.covered) {
    return receiver;
  }
  let to_l = light.position_range.xyz - receiver.position;
  let d_len = max(length(to_l), 1e-6);
  let l_dir = to_l / d_len;
  let light_dir_raw = light.direction_intensity.xyz;
  let ld_len = max(length(light_dir_raw), 1e-6);
  let light_dir = light_dir_raw / ld_len;
  receiver.covered = dot(l_dir, -light_dir) > light.color_outer_cos.w;
  return receiver;
}

fn point_shadow_layer_for(light_idx: u32) -> i32 {
  for (var s: u32 = 0u; s < 4u; s = s + 1u) {
    if (u_view.point_shadows[s].x == f32(light_idx)) {
      return i32(s);
    }
  }
  return -1;
}

fn eval_point_projection(
  in: PunctualProjectionVertex,
  light: SceneLightGpu,
  receiver: PunctualReceiver,
  basic: bool,
) -> vec4<f32> {
  let layer = point_shadow_layer_for(in.lightSlot);
  if (layer < 0) { return vec4<f32>(1.0); }
  let p_cast = u_view.point_shadows[u32(layer)];
  let p_slot = u32(p_cast.y);
  let p_fade = clamp(u_proj.point_fade[u32(layer) & 3u], 0.0, 1.0);
  let p_sh_int = clamp(light.extra.z, 0.0, 1.0) * p_fade;
  let p_near = max(p_cast.z, 0.02);
  let p_far = max(p_cast.w, p_near + 0.5);
  let p_has_bias = light.direction_intensity.z > 0.5;
  let p_bias = select(u_view.ground_color_bias.w, light.direction_intensity.x, p_has_bias);
  let p_nbias = select(0.04, max(light.direction_intensity.y, 0.0), p_has_bias);
  let geom_n = proj_reconstruct_normal(receiver.px, receiver.idims, receiver.dims, receiver.depth, receiver.position);
  var raw_vis = 1.0;
  if (basic) {
    raw_vis = eval_point_shadow_single(p_slot, light.position_range.xyz, p_near, p_far, receiver.position, geom_n, p_bias, p_nbias);
  } else {
    raw_vis = sample_point_shadow_pcf(p_slot, light.position_range.xyz, p_near, p_far, receiver.position, geom_n, p_bias, p_nbias);
  }
  let vis = mix(1.0, raw_vis, p_sh_int);
  return vec4<f32>(vis);
}

@fragment
fn fs_point(in: PunctualProjectionVertex) -> @location(0) vec4<f32> {
  let light = s_lights[in.lightSlot];
  let receiver = proj_punctual_receiver(in, light);
  if (!receiver.covered) { discard; }
  return eval_point_projection(in, light, receiver, false);
}

@fragment
fn fs_point_basic(in: PunctualProjectionVertex) -> @location(0) vec4<f32> {
  let light = s_lights[in.lightSlot];
  let receiver = proj_punctual_receiver(in, light);
  if (!receiver.covered) { discard; }
  return eval_point_projection(in, light, receiver, true);
}

fn proj_gather_row(left: vec4<f32>, right: vec4<f32>, phase: f32) -> vec2<f32> {
  return left.wx * (1.0 - phase) + left.zy + right.wx + right.zy * phase;
}

fn eval_spot_gather(slot: u32, world_pos: vec3<f32>) -> vec2<f32> {
  let shadow_clip = u_view.spot_shadow_vp[slot] * vec4<f32>(world_pos, 1.0);
  let shadow_ndc = shadow_clip.xyz / max(shadow_clip.w, 1e-5);
  let tile_uv = vec2<f32>(shadow_ndc.x * 0.5 + 0.5, 0.5 - shadow_ndc.y * 0.5);
  let in_bounds = shadow_clip.w > 1e-5 &&
    tile_uv.x >= 0.002 && tile_uv.x <= 0.998 &&
    tile_uv.y >= 0.002 && tile_uv.y <= 0.998 &&
    shadow_ndc.z >= 0.0 && shadow_ndc.z <= 1.0;
  if (!in_bounds) { return vec2<f32>(1.0, 0.0); }
  let rect = u_view.spot_shadow_atlas_rect[slot];
  let texel = u_view.shadow_atlas_meta.xy;
  let min_uv = rect.xy + texel * 1.5;
  let max_uv = rect.xy + rect.zw - texel * 1.5;
  let atlas_uv = clamp(rect.xy + tile_uv * rect.zw, min_uv, max_uv);
  let atlas_dims = vec2<f32>(1.0) / max(texel, vec2<f32>(1e-6));
  let footprint = atlas_uv * atlas_dims - 0.5;
  let phase = fract(footprint);
  let center = (floor(footprint) + 1.0) * texel;
  let ref_d = clamp(shadow_ndc.z - u_view.ground_color_bias.w, 0.0, 1.0);
  let g_tl = select(vec4<f32>(0.0), vec4<f32>(1.0), vec4<f32>(ref_d) <= textureGather(t_shadow, s_depth_nonfilter, clamp(center - texel, min_uv, max_uv)));
  let g_tr = select(vec4<f32>(0.0), vec4<f32>(1.0), vec4<f32>(ref_d) <= textureGather(t_shadow, s_depth_nonfilter, clamp(center + vec2<f32>(texel.x, -texel.y), min_uv, max_uv)));
  let g_bl = select(vec4<f32>(0.0), vec4<f32>(1.0), vec4<f32>(ref_d) <= textureGather(t_shadow, s_depth_nonfilter, clamp(center + vec2<f32>(-texel.x, texel.y), min_uv, max_uv)));
  let g_br = select(vec4<f32>(0.0), vec4<f32>(1.0), vec4<f32>(ref_d) <= textureGather(t_shadow, s_depth_nonfilter, clamp(center + texel, min_uv, max_uv)));
  let top = proj_gather_row(g_tl, g_tr, phase.x);
  let bottom = proj_gather_row(g_bl, g_br, phase.x);
  let visibility = (top.x * (1.0 - phase.y) + top.y + bottom.x + bottom.y * phase.y) * (1.0 / 9.0);
  return vec2<f32>(visibility, 1.0);
}

fn eval_spot_projection(
  in: PunctualProjectionVertex,
  light: SceneLightGpu,
  receiver: PunctualReceiver,
  use_gather: bool,
) -> vec4<f32> {
  let spot_slot_i = spot_shadow_for(in.lightSlot);
  if (spot_slot_i < 0) { return vec4<f32>(1.0); }
  let slot = u32(spot_slot_i);
  let fade_weight = u_proj.spot_fade[slot & 3u];
  if (fade_weight <= 0.0) { return vec4<f32>(1.0); }
  let extra = light.extra;
  let geom_n = proj_reconstruct_normal(receiver.px, receiver.idims, receiver.dims, receiver.depth, receiver.position);
  var sp = vec2<f32>(1.0, 0.0);
  let sp_sh = decode_light_shadow_params(extra);
  if (use_gather) {
    sp = eval_spot_gather(slot, receiver.position);
  } else {
    let l_dir = normalize(light.position_range.xyz - receiver.position);
    sp = sample_spot_shadow_pcf(slot, receiver.position, geom_n, l_dir, sp_sh.y, sp_sh.z);
  }
  if (sp.y <= 0.5) { return vec4<f32>(1.0); }
  return vec4<f32>(mix(1.0, sp.x, sp_sh.x * clamp(fade_weight, 0.0, 1.0)));
}

@fragment
fn fs_spot(in: PunctualProjectionVertex) -> @location(0) vec4<f32> {
  let light = s_lights[in.lightSlot];
  let receiver = proj_spot_receiver(in, light);
  if (!receiver.covered) { discard; }
  return eval_spot_projection(in, light, receiver, false);
}

@fragment
fn fs_spot_compact(in: PunctualProjectionVertex) -> @location(0) vec4<f32> {
  let light = s_lights[in.lightSlot];
  let receiver = proj_spot_receiver(in, light);
  if (!receiver.covered) { discard; }
  return eval_spot_projection(in, light, receiver, false);
}

@fragment
fn fs_spot_gather(in: PunctualProjectionVertex) -> @location(0) vec4<f32> {
  let light = s_lights[in.lightSlot];
  let receiver = proj_spot_receiver(in, light);
  if (!receiver.covered) { discard; }
  return eval_spot_projection(in, light, receiver, true);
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
  const matStruct = buildForwardMaterialStructWgsl(custom?.extraVec4Count ?? 0);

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
  @location(3) @interpolate(flat) tint: vec4<f32>,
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
  let has_tint = obj.params0.w > 0.0;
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

${PMREM_ARRAY_SAMPLING_WGSL}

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
${WGSL_CLIP_PLANES_GUARD}
  let is_transparent = (mat_flags & 1u) != 0u;
  let is_no_blending = (mat_flags & 2048u) != 0u;
  if (!is_transparent && !is_no_blending) {
    alpha = 1.0;
  }
  let is_premul = (mat_flags & 1024u) != 0u;
  let is_additive = (mat_flags & 8192u) != 0u;
  let skip_fog = (mat_flags & 64u) != 0u;
  let apply_inline_fog = !skip_fog && (is_transparent || (u_view.view_flags.x & ${KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG}u) == 0u);
  if ((mat_flags & 8u) != 0u) {
    let unlit_raw = base * u_view.camera_pos_exposure.w;
    let unlit_hdr = select(unlit_raw, apply_view_fog(unlit_raw, in.world_pos, is_additive), apply_inline_fog);
    let unlit_out = select(unlit_hdr, unlit_hdr * alpha, is_premul);
    return vec4<f32>(kernel_sanitize_signed_hdr(unlit_out), alpha);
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
  let hemi_kd = eval_dielectric_diffuse_kd(f0_dielectric, dielectric_f90, roughness, metallic, ndotv);
  let screen_ao = select(
    1.0,
    mix(1.0, screen_vis.a, clamp(u_view_skylight.flags.z, 0.0, 1.0)),
    u_view_skylight.flags.y > 0.5 && u_view_skylight.flags.z > 0.0,
  );
  let eff_ao = ao * screen_ao;
  var ambient = base_diff * hemi_kd * base_hemi_irr * eff_ao;
  if (u_view.env_meta.x > 0.0) {
    let ibl_scale = u_view.env_meta.x * max(u_mat.normal_extra.z, 0.0);
    // Off-specular peak direction for GGX IBL (UE 5.8.1 GetOffSpecularPeakReflectionDir).
    let r2 = roughness * roughness;
    let off_smooth = clamp(1.0 - r2, 0.0, 1.0);
    let off_lerp = off_smooth * (sqrt(off_smooth) + r2);
    let r_dir = normalize(mix(n, reflect(-v, n), off_lerp));
    let _er = u_view.env_rotation;
    let _eqi = vec3<f32>(-_er.x, -_er.y, -_er.z);
    let _rt = 2.0 * cross(_eqi, r_dir);
    let r_dir_rot = r_dir + _er.w * _rt + cross(_eqi, _rt);
    let _nt = 2.0 * cross(_eqi, n);
    let n_rot = n + _er.w * _nt + cross(_eqi, _nt);
    // CubeUV 2D PMREM lookup matching ibl-sampling.wgsl / ecs-env-sync.ts (Y-flipped).
    let r_dir_pmrem = vec3<f32>(r_dir_rot.x, -r_dir_rot.y, r_dir_rot.z);
    let env_rad = samplePmrem(prefilterMap, s_env_cube, r_dir_pmrem, roughness) * ibl_scale;
    // Full 9-coefficient L0-L2 spherical harmonics irradiance matching shaders.ts, with PMREM diffuse fallback.
    let n_pmrem = vec3<f32>(n_rot.x, -n_rot.y, n_rot.z);
    var env_irr = samplePmrem(prefilterMap, s_env_cube, n_pmrem, 1.0) * ibl_scale;
    let use_sky_sh = skySh.coeffs[6].w > 0.5;
    if (use_sky_sh || u_view.env_sky_sh[6].w > 0.5) {
      var sh = u_view.env_sky_sh;
      if (use_sky_sh) { sh = skySh.coeffs; }
      let _sh_lin = vec4<f32>(n_rot, 1.0);
      let _sh_quad = n_rot.xyzz * n_rot.yzzx;
      let _sh_diff = n_rot.x * n_rot.x - n_rot.y * n_rot.y;
      let _sh_a = vec3<f32>(dot(sh[0], _sh_lin), dot(sh[1], _sh_lin), dot(sh[2], _sh_lin));
      let _sh_b = vec3<f32>(dot(sh[3], _sh_quad), dot(sh[4], _sh_quad), dot(sh[5], _sh_quad));
      env_irr = max(_sh_a + _sh_b + sh[6].xyz * _sh_diff, vec3<f32>(0.0)) * ibl_scale;
    }
    ambient = ambient + eval_ibl_multiscatter(base_diff, base, f0_dielectric, dielectric_f90, roughness, metallic, ndotv, eff_ao, env_rad, env_irr, 1.0);
  } else {
    let sky_irradiance_only = (u_view.view_flags.x & 256u) != 0u;
    if (sky_i > 0.0 && !sky_irradiance_only) {
      let solid_rad = u_view.sky_color_intensity.rgb * sky_i;
      ambient = eval_ibl_multiscatter(base_diff, base, f0_dielectric, dielectric_f90, roughness, metallic, ndotv, eff_ao, solid_rad, base_hemi_irr, 1.0);
    }
  }
  let lit_raw = (ambient + direct + emissive) * u_view.camera_pos_exposure.w;
  let fogged = select(lit_raw, apply_view_fog(lit_raw, in.world_pos, is_additive), apply_inline_fog);
  let out_rgb = select(fogged, fogged * alpha, is_premul);
  return vec4<f32>(kernel_sanitize_hdr(out_rgb), alpha);
}
`;
}

export function buildForwardDepthPrepassCustomWgsl(
  custom?: ForwardScreenShadowReceiverCustomOptions,
): string {
  const skinned = custom?.skinned === true;
  const matStruct = buildForwardMaterialStructWgsl(custom?.extraVec4Count ?? 0);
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
  @location(2) @interpolate(flat) tint_a: f32,
  @location(3) v_alpha: f32,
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
  let has_tint = obj.params0.w > 0.0;
  out.tint_a = select(1.0, obj.params0.a, has_tint);
  let has_vcolor = tangent.w > 1.5;
  out.v_alpha = select(1.0, select(1.0, clamp(tangent.w - 3.0, 0.0, 1.0), tangent.w >= 2.5), has_vcolor);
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
  let v_a = select(1.0, in.v_alpha, (mat_flags & 32u) != 0u);
  let alpha = clamp(eff_tex_a * u_mat.albedo.a * in.tint_a * v_a, 0.0, 1.0);
  if ((mat_flags & 2u) != 0u && alpha <= u_mat.pbr_params.z) {
    discard;
  }
${WGSL_CLIP_PLANES_GUARD}
}
`;
}

export const WGSL_FORWARD_SCREEN_SHADOW_RECEIVER = buildForwardScreenShadowReceiverWgsl();

// ---------------------------------------------------------------------------
// Authoritative Route A (#5368) — Reverse-Z 3-Array Shadow Projection + Inline HDRP SSAO
// Exact port of `7122a08ab8~1:packages/shader/src/forward-directional-shadow.wgsl`
// and `9f09ae2490~1:packages/render/src/pipeline/forward-directional-shadow.ts`
// ready for Phase 2 BCD-Core & Wave D 3-typed-array shadow bindings.
// ---------------------------------------------------------------------------

export interface ForwardDirectionalShadowRouteAWgslOptions {
  readonly point?: boolean | undefined;
  readonly spot?: boolean | undefined;
  readonly punctual?: boolean | undefined;
  readonly shadowParams?: boolean | undefined;
}

const ROUTE_A_FULLSCREEN_AND_DEPTH_WGSL = /* wgsl */ `
struct FullscreenOutput {
  @builtin(position) position : vec4<f32>,
  @location(0) uv : vec2<f32>,
};

struct SsaoVsOut {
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

fn sceneFragmentViewZ(position : vec4<f32>, temporalProjection : vec4<f32>) -> f32 {
  let orthographicViewZ = -(temporalProjection.y -
    position.z * (temporalProjection.y - temporalProjection.x));
  return select(
    -1.0 / position.w,
    orthographicViewZ,
    temporalProjection.z >= 0.5,
  );
}

fn depthPyramidLevelSize(pyramid : texture_2d<f32>, level : u32) -> vec2<u32> {
  return max(textureDimensions(pyramid, 0) >> vec2<u32>(level), vec2<u32>(1u));
}

fn depthPyramidViewportCells(pyramid : texture_2d<f32>, level : u32, sourceSize : vec2<u32>) -> vec2<f32> {
  let levelSize = vec2<f32>(depthPyramidLevelSize(pyramid, level));
  let padded = any(textureDimensions(pyramid, 0) > max(sourceSize / 2u, vec2<u32>(1u)));
  return select(levelSize, vec2<f32>(sourceSize) / exp2(f32(level + 1u)), padded);
}

fn depthPyramidViewportCell(uv : vec2<f32>, pyramid : texture_2d<f32>, level : u32, sourceSize : vec2<u32>) -> vec2<u32> {
  let maxCell = depthPyramidLevelSize(pyramid, level) - 1u;
  return min(vec2<u32>(max(uv * depthPyramidViewportCells(pyramid, level, sourceSize), vec2<f32>(0.0))), maxCell);
}
`;

const ROUTE_A_STRUCTS_AND_INLINE_SSAO_WGSL = /* wgsl */ `
struct RouteAView {
  worldViewProj : mat4x4<f32>,
  inverseViewProj : mat4x4<f32>,
  cameraPos : vec3<f32>,
  viewportWidth : f32,
  lightDir : vec3<f32>,
  viewportHeight : f32,
  temporalProjection : vec4<f32>,      // x=near, y=far, z=ortho, w=mappedSunFlag
  directionalShadowFilter : vec4<f32>, // x=profile, y=pcssAngularRadius, z=pcssMaxPenumbraTexels, w=contactRayLength
  cascadeMeta : vec4<f32>,             // x=cascadeCount, y=depthBias, z=cascadeBlend, w=0
  splitPlanes : array<vec4<f32>, 4>,   // [distance, texelWorld, depthSpan, mode/fade]
};

struct DirectLightSlot {
  position : vec4<f32>,            // xyz=pos, w=invRangeSquared
  colorTimesIntensity : vec4<f32>, // rgb=color*I, w=cosInner
  direction : vec4<f32>,           // xyz=dir, w=cosOuter
  auxiliary : vec4<f32>,           // x=depthBias, y=normalBias, z=shadowIntensity, w=decay
  metadata : vec4<u32>,            // x=flags/kernel, y=tileOrLayer, z=channel, w=kind
};

struct ScreenSsaoUniform {
  view : mat4x4<f32>,
  projection : mat4x4<f32>,
  inverseProjection : mat4x4<f32>,
  shape : vec4<f32>,
  kernel : vec4<f32>,
  mip : vec4<f32>,
  phase : vec4<f32>,
  sourceExtent : vec4<f32>,
};

struct ScreenToShadow {
  cascade : array<mat4x4<f32>, 4>,
  spot : array<mat4x4<f32>, 4>,
  spotVolume : array<mat4x4<f32>, 4>,
  transition : vec4<f32>,
  clipSplits : vec4<f32>,
  clipBlendStarts : vec4<f32>,
  atlas : vec4<f32>,
  spotFade : vec4<f32>,
  pointFade : vec4<f32>,
  effects : vec4<f32>, // mapped sun, contact shadow, temporal phase, AO source
};

fn screenSsaoPositionAtDistance(uv : vec2<f32>, distance : f32) -> vec3<f32> {
  let projection = screenSsao.projection;
  let z = -distance;
  let clipW = projection[2].w * z + projection[3].w;
  let ndc = uv * vec2<f32>(2.0, -2.0) + vec2<f32>(-1.0, 1.0);
  let xy = (ndc * clipW - projection[2].xy * z - projection[3].xy) /
    vec2<f32>(projection[0].x, projection[1].y);
  return vec3<f32>(xy, z);
}

fn screenSsaoSafeNormal(n : vec3<f32>) -> vec3<f32> {
  return select(vec3<f32>(0.0, 0.0, 1.0), n * inverseSqrt(max(dot(n, n), 1e-12)), dot(n, n) > 1e-12);
}

fn screenSsaoReconstruct(source : texture_depth_2d, pixel : vec2<i32>, depth : f32) -> ReconstructedDepthSurface {
  return reconstructDepthSurface(source, pixel, depth, screenSsao.inverseProjection, vec3<f32>(0.0, 0.0, 1.0));
}

fn screenSsaoRotateToWorld(value : vec3<f32>) -> vec3<f32> {
  return transpose(mat3x3<f32>(screenSsao.view[0].xyz, screenSsao.view[1].xyz, screenSsao.view[2].xyz)) * value;
}

fn screenAoResolvedAtPixel(pixel : vec2<i32>) -> f32 {
  return textureLoad(ssaoFurthestDepth, pixel, 0).r;
}

fn screenSsaoPattern(position : vec2<f32>) -> vec2<f32> {
  let pattern = array<u32, 16>(
    0x80f0u, 0xdb43u, 0xe093u, 0xc1e1u,
    0xdd59u, 0xc5c5u, 0x9803u, 0xd926u,
    0xf0aeu, 0xf280u, 0x93e1u, 0xa81eu,
    0xba29u, 0xaff2u, 0xfa67u, 0xe3c2u,
  );
  let texel = vec2<u32>(position + screenSsao.phase.xy) & vec2<u32>(3u);
  let rg = pattern[texel.x + texel.y * 4u];
  return vec2<f32>(f32(rg & 255u), f32(rg >> 8u)) * (2.0 / 255.0) - 1.0;
}

fn screenSsaoWedge(uv : vec2<f32>, center : vec3<f32>, weightedNormal : vec3<f32>) -> f32 {
  let pixel = vec2<i32>(depthPyramidViewportCell(uv, ssaoFurthestDepth, 0u, vec2<u32>(screenSsao.sourceExtent.xy)));
  let distance = textureLoad(ssaoFurthestDepth, pixel, 0).r;
  if (distance <= 0.0) { return 0.0; }
  let delta = screenSsaoPositionAtDistance(uv, distance) - center;
  return clamp(dot(delta, weightedNormal) / max(dot(delta, delta), 1e-12), 0.0, 1.0);
}

fn screenSsaoVisibility(in : SsaoVsOut, surface : vec4<f32>) -> f32 {
  let depth = surface.w;
  if (depth <= 0.0 || depth >= screenSsao.shape.z) { return 1.0; }
  let normal = screenSsaoSafeNormal(surface.xyz);
  let level = screenSsao.mip.w;
  let center = screenSsaoPositionAtDistance(in.uv, depth) +
    screenSsao.kernel.z * depth * exp2(level) * normal;
  let centerClip = screenSsao.projection * vec4<f32>(center, 1.0);
  let centerUv = centerClip.xy / centerClip.w * vec2<f32>(0.5, -0.5) + 0.5;
  let worldSpace = screenSsao.kernel.y > 0.5;
  let radius = screenSsao.kernel.x * select(depth / 4.0, 1.0, worldSpace) *
    pow(screenSsao.mip.y, level) * 0.25;
  let projectionScale = vec2<f32>(screenSsao.projection[0].x, -screenSsao.projection[1].y);
  let screenRadius = projectionScale * radius * (0.5 / centerClip.w);
  let noise = screenSsaoPattern(in.position.xy);
  let weightedNormal = normal * (0.08 * select(depth, 10.0, worldSpace));
  let smallDisk = array<vec2<f32>, 3>(vec2<f32>(0.0, -0.43), vec2<f32>(0.406, 0.5698), vec2<f32>(-0.58, 0.814));
  let largeDisk = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 0.2), vec2<f32>(0.325, 0.101), vec2<f32>(0.272, -0.396),
    vec2<f32>(-0.385, -0.488), vec2<f32>(-0.711, 0.274), vec2<f32>(0.06, 0.9));
  let quality = u32(screenSsao.kernel.w);
  let large = quality == 4u;
  let steps = max(1u, min(quality, 3u));
  let directions = select(3u, 6u, large);
  var visibility = 0.0001;
  for (var axis = 0u; axis < directions; axis++) {
    var disk = largeDisk[axis];
    if (!large) { disk = smallDisk[axis]; }
    let direction = (disk.x * noise + disk.y * vec2<f32>(-noise.y, noise.x)) * screenRadius;
    var peak = vec2<f32>(0.0);
    for (var step = 1u; step <= steps; step++) {
      let offset = direction * (f32(step) / f32(steps));
      peak = max(peak, vec2<f32>(screenSsaoWedge(centerUv + offset, center, weightedNormal),
                                 screenSsaoWedge(centerUv - offset, center, weightedNormal)));
    }
    let open = 1.0 - peak;
    visibility += dot(open, open);
  }
  return visibility / (f32(directions * 2u) + 0.0001);
}

fn screenSsaoQuad(in : SsaoVsOut, normal : vec3<f32>, visibility : f32) -> f32 {
  let center = vec4<f32>(normal, visibility);
  let parity = vec2<f32>(vec2<u32>(in.position.xy) & vec2<u32>(1u)) * 2.0 - 1.0;
  let horizontal = center - dpdxFine(center) * parity.x;
  let vertical = center - dpdyFine(center) * parity.y;
  let alignment = clamp(vec2<f32>(dot(normal, horizontal.xyz), dot(normal, vertical.xyz)), vec2<f32>(0.0), vec2<f32>(1.0));
  let squared = alignment * alignment;
  let weight = squared * squared;
  let filtered = (visibility + dot(vec2<f32>(horizontal.w, vertical.w), weight)) / (1.0 + weight.x + weight.y);
  let quality = u32(screenSsao.kernel.w);
  return select(visibility, filtered, quality == 1u || quality == 2u);
}

fn screenSsaoResolvedDepth(in : SsaoVsOut, surface : vec4<f32>, valid : bool) -> f32 {
  let visibility = screenSsaoVisibility(in, surface);
  let fade = clamp(1.0 - (screenSsao.shape.z - surface.w) / screenSsao.shape.w, 0.0, 1.0);
  let faded = mix(visibility, 1.0, fade);
  let shaped = 1.0 - (1.0 - pow(abs(faded), screenSsao.shape.y)) * screenSsao.shape.x;
  let normal = select(vec3<f32>(0.0), screenSsaoSafeNormal(surface.xyz), valid);
  let filtered = screenSsaoQuad(in, normal, select(1.0, shaped, valid));
  return select(1.0, filtered, valid && surface.w < screenSsao.shape.z);
}
`;

const ROUTE_A_DIRECTIONAL_AND_CONTACT_WGSL = /* wgsl */ `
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
  frame : f32,
) -> ContactShadowHit {
  let miss = ContactShadowHit(vec2<i32>(0), 1.0);
  let rayLength = view.directionalShadowFilter.w;
  if (rayLength <= 0.0) { return miss; }
  let toLight = normalize(-view.lightDir);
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
  let noiseCoord = vec2<f32>(originPixel) + 5.588238 * frame;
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

@vertex fn vs_main(@builtin(vertex_index) index : u32) -> FullscreenOutput {
  var output = fullscreen_triangle(index);
  output.position.z = 0.0;
  return output;
}

fn receiverClip(position : vec2<f32>, depth : f32) -> vec4<f32> {
  let uv = position / vec2<f32>(view.viewportWidth, view.viewportHeight);
  return vec4<f32>(uv * vec2<f32>(2.0, -2.0) + vec2<f32>(-1.0, 1.0), depth, 1.0);
}

fn projectionGather(atlas : texture_depth_2d_array, layer : i32, uv : vec2<f32>,
    adjustedReference : vec4<f32>, baseReference : f32, invTransition : f32) -> vec4<f32> {
  let depth = textureGather(atlas, projectionDepthSampler, uv, layer);
  return clamp(max(adjustedReference, vec4<f32>(baseReference)) - depth * invTransition, vec4<f32>(0.0), vec4<f32>(1.0));
}

fn projectionRow(left : vec4<f32>, right : vec4<f32>, phase : f32) -> vec2<f32> {
  return left.wx * (1.0 - phase) + left.zy + right.wx + right.zy * phase;
}

fn projectionFiveRow(atlas : texture_depth_2d_array, layer : i32, center : vec2<f32>,
    span : f32, phase : f32, adjustedReference : vec4<f32>, stepX : f32, baseReference : f32, invTransition : f32) -> vec2<f32> {
  let left = projectionGather(atlas, layer, center - vec2<f32>(span, 0.0), adjustedReference - 2.0 * stepX, baseReference, invTransition);
  let middle = projectionGather(atlas, layer, center, adjustedReference, baseReference, invTransition);
  let right = projectionGather(atlas, layer, center + vec2<f32>(span, 0.0), adjustedReference + 2.0 * stepX, baseReference, invTransition);
  return projectionRow(left, right, phase) + middle.wx + middle.zy;
}

fn projectionPcf(atlas : texture_depth_2d_array, layer : i32, uv : vec2<f32>,
    reference : f32, invTransition : f32, kernel : u32, gradient : vec2<f32>) -> f32 {
  let dimensions = screenToShadow.atlas.x;
  let texel = vec2<f32>(screenToShadow.atlas.y);
  let footprint = uv * dimensions - 0.5;
  let phase = fract(footprint);
  let center = (floor(footprint) + 1.0) * texel;
  let step = gradient * (screenToShadow.atlas.y * invTransition);
  let baseReference = 1.0 + reference * invTransition;
  let referenceAtCenter = baseReference + dot(vec2<f32>(0.5) - phase, step);
  let biasA = 0.5 * (step.y - step.x);
  let biasB = 0.5 * (step.y + step.x);
  let adjustedReference = vec4<f32>(referenceAtCenter) + vec4<f32>(biasA, biasB, -biasA, -biasB);
  if (kernel == 1u) {
    let value = projectionGather(atlas, layer, center, adjustedReference, baseReference, invTransition);
    return mix(mix(value.w, value.z, phase.x), mix(value.x, value.y, phase.x), phase.y);
  }
  if (kernel == 3u) {
    let top = projectionRow(
      projectionGather(atlas, layer, center - texel, adjustedReference - step.x - step.y, baseReference, invTransition),
      projectionGather(atlas, layer, center + texel * vec2<f32>(1.0, -1.0), adjustedReference + step.x - step.y, baseReference, invTransition),
      phase.x);
    let bottom = projectionRow(
      projectionGather(atlas, layer, center + texel * vec2<f32>(-1.0, 1.0), adjustedReference - step.x + step.y, baseReference, invTransition),
      projectionGather(atlas, layer, center + texel, adjustedReference + step.x + step.y, baseReference, invTransition),
      phase.x);
    return (top.x * (1.0 - phase.y) + top.y + bottom.x + bottom.y * phase.y) * (1.0 / 9.0);
  }
  let span = 2.0 * texel;
  let top = projectionFiveRow(atlas, layer, center - vec2<f32>(0.0, span.y),
    span.x, phase.x, adjustedReference - 2.0 * step.y, step.x, baseReference, invTransition);
  let middle = projectionFiveRow(atlas, layer, center, span.x, phase.x, adjustedReference, step.x, baseReference, invTransition);
  let bottom = projectionFiveRow(atlas, layer, center + vec2<f32>(0.0, span.y),
    span.x, phase.x, adjustedReference + 2.0 * step.y, step.x, baseReference, invTransition);
  return (top.x * (1.0 - phase.y) + top.y + middle.x + middle.y + bottom.x + bottom.y * phase.y) * 0.04;
}

fn receiverShadowGradient(matrix : mat4x4<f32>, clip : vec4<f32>, projected : vec3<f32>,
    depthDelta : vec2<f32>) -> vec2<f32> {
  let dx = matrix[0] * (2.0 / view.viewportWidth) + matrix[2] * depthDelta.x;
  let dy = matrix[1] * (-2.0 / view.viewportHeight) + matrix[2] * depthDelta.y;
  let plane = cross(dx.xyz - projected * dx.w, dy.xyz - projected * dy.w);
  let signedGrad = -plane.xy * sign(plane.z) / max(abs(plane.z), max(length(plane) * 0.0872665, 1e-25));
  let contiguous = max(abs(dx.w), abs(dy.w)) < abs(clip.w) * 0.25;
  return select(vec2<f32>(0.0), signedGrad, contiguous);
}

fn receiverAxisDepthDelta(pixel : vec2<i32>, axis : vec2<i32>, depth : f32, extent : vec2<i32>) -> f32 {
  let low = pixel - axis;
  let high = pixel + axis;
  let lowDepth = textureLoad(sceneDepth, clamp(low, vec2<i32>(0), extent - 1), 0);
  let highDepth = textureLoad(sceneDepth, clamp(high, vec2<i32>(0), extent - 1), 0);
  let a = depth - lowDepth;
  let b = highDepth - depth;
  let validLow = lowDepth > 0.0 && all(low >= vec2<i32>(0));
  let validHigh = highDepth > 0.0 && all(high < extent);
  if (!validLow) { return select(0.0, b, validHigh); }
  if (!validHigh) { return a; }
  let difference = abs(a - b);
  let major = max(abs(a), abs(b));
  let minor = min(abs(a), abs(b));
  if (difference <= major * 0.125 || minor <= major * 0.25) {
    return select(b, a, abs(a) <= abs(b));
  }
  let low2 = pixel - 2 * axis;
  let high2 = pixel + 2 * axis;
  let lowDepth2 = textureLoad(sceneDepth, clamp(low2, vec2<i32>(0), extent - 1), 0);
  let highDepth2 = textureLoad(sceneDepth, clamp(high2, vec2<i32>(0), extent - 1), 0);
  let aError = select(1.0, abs(a - (lowDepth - lowDepth2)), lowDepth2 > 0.0 && all(low2 >= vec2<i32>(0)));
  let bError = select(1.0, abs(b - (highDepth2 - highDepth)), highDepth2 > 0.0 && all(high2 < extent));
  return select(b, a, aError < bError || (aError == bError && abs(a) <= abs(b)));
}

fn pickCascadeLayer(viewDepth : f32, count : u32) -> u32 {
  var layer : u32 = count - 1u;
  for (var i : u32 = 0u; i < count - 1u; i = i + 1u) {
    if (viewDepth < view.splitPlanes[i].x) {
      layer = i;
      break;
    }
  }
  return layer;
}

fn directionalCascadeBlend(first : u32, count : u32, viewDepth : f32) -> f32 {
  let blendFrac = view.cascadeMeta.z;
  if (first + 1u >= count || blendFrac <= 0.0) { return 0.0; }
  let splitDist = view.splitPlanes[first].x;
  let start = splitDist * (1.0 - blendFrac);
  return clamp((viewDepth - start) / max(splitDist - start, 1e-5), 0.0, 1.0);
}

fn receiverViewDepth(pixel : vec2<f32>, depth : f32, clip : vec4<f32>) -> f32 {
  let inverse = view.inverseViewProj;
  let worldW = dot(vec4<f32>(inverse[0].w, inverse[1].w, inverse[2].w, inverse[3].w), clip);
  return -sceneFragmentViewZ(vec4<f32>(pixel, depth, worldW), view.temporalProjection);
}

const SHADOW_VOGEL_OFFSETS = array<vec2<f32>, 5>(
  vec2<f32>(0.3162277660, 0.0), vec2<f32>(-0.4038735677, 0.3699812715),
  vec2<f32>(0.0618193228, -0.7043992982), vec2<f32>(0.5090564736, 0.6639740256),
  vec2<f32>(-0.9341812369, -0.1652435071),
);
const PCSS_DISK_OFFSETS = array<vec2<f32>, 32>(
  vec2<f32>(-0.326, -0.945), vec2<f32>(0.236, -0.873), vec2<f32>(0.891, -0.404), vec2<f32>(-0.761, -0.581),
  vec2<f32>(0.612, 0.146), vec2<f32>(-0.148, 0.514), vec2<f32>(-0.527, -0.109), vec2<f32>(0.074, 0.911),
  vec2<f32>(-0.944, 0.238), vec2<f32>(0.444, -0.736), vec2<f32>(0.707, 0.641), vec2<f32>(-0.184, -0.342),
  vec2<f32>(0.318, 0.382), vec2<f32>(-0.638, 0.526), vec2<f32>(0.955, -0.083), vec2<f32>(-0.401, 0.816),
  vec2<f32>(-0.083, -0.632), vec2<f32>(0.539, -0.262), vec2<f32>(-0.735, -0.168), vec2<f32>(0.162, 0.719),
  vec2<f32>(-0.841, 0.003), vec2<f32>(0.791, 0.332), vec2<f32>(-0.291, -0.791), vec2<f32>(0.021, -0.224),
  vec2<f32>(0.386, 0.799), vec2<f32>(-0.558, 0.134), vec2<f32>(0.638, -0.555), vec2<f32>(-0.189, 0.957),
  vec2<f32>(-0.977, -0.117), vec2<f32>(0.271, 0.589), vec2<f32>(0.819, -0.719), vec2<f32>(-0.472, -0.409),
);

fn clipFromShadowUv(position : vec4<f32>) -> vec4<f32> {
  return vec4<f32>(2.0 * position.x - position.w, position.w - 2.0 * position.y, position.zw);
}

fn shadowVogelRotation(pixel : vec2<f32>) -> vec2<f32> {
  let angle = fract(52.9829189 * fract(dot(pixel, vec2<f32>(0.06711056, 0.00583715)))) * 6.2831853;
  return vec2<f32>(cos(angle), sin(angle));
}

fn sampleShadow2dNearest(atlas : texture_depth_2d_array, uv : vec2<f32>, layer : i32,
    depthRef : f32, extent : vec2<f32>) -> f32 {
  let dims = vec2<f32>(textureDimensions(atlas));
  let px = clamp(floor(uv * dims), vec2<f32>(0.0), dims * extent - vec2<f32>(1.0));
  return textureSampleCompareLevel(atlas, shadowSampler, (px + vec2<f32>(0.5)) / dims, layer, depthRef);
}

fn sampleShadow2dSoft(atlas : texture_depth_2d_array, uv : vec2<f32>, layer : i32,
    texel : vec2<f32>, depthRef : f32, extent : vec2<f32>) -> f32 {
  let phase = fract(uv / texel + vec2<f32>(0.5));
  let base = uv - phase * texel;
  let wx = vec4<f32>(1.0 - phase.x, 1.0, 1.0, phase.x);
  let wy = vec4<f32>(1.0 - phase.y, 1.0, 1.0, phase.y);
  var sum = 0.0;
  for (var y = 0u; y < 4u; y++) {
    for (var x = 0u; x < 4u; x++) {
      let c = clamp(base + (vec2<f32>(f32(x), f32(y)) - vec2<f32>(1.0)) * texel, texel * 0.5, extent - texel * 0.5);
      sum += textureSampleCompareLevel(atlas, shadowSampler, c, layer, depthRef) * wx[x] * wy[y];
    }
  }
  return sum / 9.0;
}

fn sampleShadow2dVogel(atlas : texture_depth_2d_array, uv : vec2<f32>, layer : i32,
    texel : vec2<f32>, depthRef : f32, pixel : vec2<f32>, extent : vec2<f32>, grad : vec2<f32>) -> f32 {
  let physTexel = vec2<f32>(1.0) / vec2<f32>(textureDimensions(atlas));
  if (any(texel <= vec2<f32>(0.0))) {
    return textureSampleCompareLevel(atlas, shadowSampler, clamp(uv, physTexel * 0.5, extent - physTexel * 0.5), layer, depthRef);
  }
  let rot = shadowVogelRotation(pixel);
  var lit = 0.0;
  for (var i = 0u; i < 5u; i++) {
    let pt = SHADOW_VOGEL_OFFSETS[i];
    let off = vec2<f32>(pt.x * rot.x - pt.y * rot.y, pt.x * rot.y + pt.y * rot.x);
    let sampleUv = clamp(uv + off * texel, physTexel * 0.5, extent - physTexel * 0.5);
    let tapDepth = clamp(depthRef + max(0.0, dot(grad, sampleUv - uv)), 0.0, 1.0);
    lit += textureSampleCompareLevel(atlas, shadowSampler, sampleUv, layer, tapDepth);
  }
  return lit * 0.2;
}

fn sampleShadow2dPunctual(atlas : texture_depth_2d_array, uv : vec2<f32>, layer : i32,
    texel : vec2<f32>, depthRef : f32, kernelSize : f32, pixel : vec2<f32>, extent : vec2<f32>, grad : vec2<f32>) -> f32 {
  let radius = max(0.0, (kernelSize - 1.0) * 0.5);
  if (radius == 0.0) {
    let edge = vec2<f32>(0.5) / vec2<f32>(textureDimensions(atlas));
    return textureSampleCompareLevel(atlas, shadowSampler, clamp(uv, edge, extent - edge), layer, depthRef);
  }
  return sampleShadow2dVogel(atlas, uv, layer, texel * radius, depthRef, pixel, extent, grad);
}

fn directionalPointCompare(center : vec2<f32>, layer : i32, origin : vec2<f32>, depth : f32, gradient : vec2<f32>) -> f32 {
  let size = vec2<f32>(textureDimensions(shadowMap));
  let refDepth = max(0.0, depth + max(0.0, dot(gradient, (center - origin) * size)));
  let px = clamp(vec2<i32>(center * size), vec2<i32>(0), vec2<i32>(size) - vec2<i32>(1));
  return select(0.0, 1.0, refDepth > textureLoad(shadowMap, px, layer, 0));
}

fn directionalPlaneCompare(uv : vec2<f32>, layer : i32, originUv : vec2<f32>, depth : f32,
    gradient : vec2<f32>, extent : vec2<f32>) -> f32 {
  if (view.splitPlanes[0].w > 0.5) {
    return textureSampleCompareLevel(shadowMap, shadowSampler, uv, layer, depth);
  }
  let size = vec2<f32>(textureDimensions(shadowMap));
  let pos = uv * size - vec2<f32>(0.5);
  let base = floor(pos);
  let phase = fract(pos);
  let lo = clamp(base, vec2<f32>(0.0), size * extent - vec2<f32>(1.0));
  let hi = clamp(base + vec2<f32>(1.0), vec2<f32>(0.0), size * extent - vec2<f32>(1.0));
  let stored = vec4<f32>(
    textureLoad(shadowMap, vec2<i32>(lo), layer, 0),
    textureLoad(shadowMap, vec2<i32>(vec2<f32>(hi.x, lo.y)), layer, 0),
    textureLoad(shadowMap, vec2<i32>(vec2<f32>(lo.x, hi.y)), layer, 0),
    textureLoad(shadowMap, vec2<i32>(hi), layer, 0));
  let x = vec4<f32>(lo.x, hi.x, lo.x, hi.x) + vec4<f32>(0.5);
  let y = vec4<f32>(lo.y, lo.y, hi.y, hi.y) + vec4<f32>(0.5);
  let plane = gradient.x * (x - vec4<f32>(originUv.x * size.x)) + gradient.y * (y - vec4<f32>(originUv.y * size.y));
  let ref4 = max(vec4<f32>(0.0), vec4<f32>(depth) + max(vec4<f32>(0.0), plane));
  let lit = select(vec4<f32>(0.0), vec4<f32>(1.0), (ref4 > stored) | (stored <= vec4<f32>(0.0)));
  return dot(lit, vec4<f32>((1.0 - phase.x) * (1.0 - phase.y), phase.x * (1.0 - phase.y), (1.0 - phase.x) * phase.y, phase.x * phase.y));
}

fn sampleDirectionalSoftPcf(uv : vec2<f32>, layer : i32, depth : f32, gradient : vec2<f32>, extent : vec2<f32>) -> f32 {
  let texel = vec2<f32>(1.0) / vec2<f32>(textureDimensions(shadowMap));
  let phase = fract(uv / texel + vec2<f32>(0.5));
  let base = uv - phase * texel;
  let wx = vec4<f32>(1.0 - phase.x, 1.0, 1.0, phase.x);
  let wy = vec4<f32>(1.0 - phase.y, 1.0, 1.0, phase.y);
  var sum = 0.0;
  for (var y = 0u; y < 4u; y++) {
    for (var x = 0u; x < 4u; x++) {
      let c = clamp(base + (vec2<f32>(f32(x), f32(y)) - vec2<f32>(1.0)) * texel, texel * 0.5, extent - texel * 0.5);
      sum += directionalPointCompare(c, layer, uv, depth, gradient) * wx[x] * wy[y];
    }
  }
  return sum / 9.0;
}

fn sampleDirectionalSizedPcf(uv : vec2<f32>, layer : i32, depth : f32, gradient : vec2<f32>,
    extent : vec2<f32>, kernel : u32) -> f32 {
  let texel = vec2<f32>(1.0) / vec2<f32>(textureDimensions(shadowMap));
  let tileHi = extent - texel;
  let spacing = select(1.0, max(1.0 + view.splitPlanes[2].w, 0.0) / (f32(kernel - 1u) * 0.5), view.splitPlanes[0].w < 0.5);
  let step = texel * spacing;
  let half = select(2, 1, kernel == 3u);
  var blocked = 0.0;
  for (var x = -half; x <= half; x++) {
    for (var y = -half; y <= half; y++) {
      let offsetUv = clamp(uv + vec2<f32>(f32(x), f32(y)) * step, texel, tileHi);
      blocked += 1.0 - directionalPlaneCompare(offsetUv, layer, uv, depth, gradient, extent);
    }
  }
  return 1.0 - blocked / select(25.0, 9.0, kernel == 3u);
}

fn sampleDirectionalPcss(tileUv : vec2<f32>, layer : u32, biasedDepth : f32,
    planeGradient : vec2<f32>, profile : u32) -> f32 {
  let shadowSize = textureDimensions(shadowMap, 0);
  let sizeF = vec2<f32>(shadowSize);
  let baseTexel = vec2<i32>(floor(tileUv * sizeF));
  let hash = u32(baseTexel.x) * 1664525u + u32(baseTexel.y) * 1013904223u + (layer + 1u) * 374761393u;
  let angle = f32(hash % 6283u) * 0.001;
  let cs = cos(angle);
  let sn = sin(angle);
  let rawTaps = select(8u, 16u, profile == 5u);
  let compareTaps = select(16u, 32u, profile == 5u);
  let rawRadius = select(2.0, 3.0, profile == 5u);
  let tileMax = max(vec2<i32>(1), vec2<i32>(shadowSize) - vec2<i32>(2));
  var blockerDepth = 0.0;
  var blockerCount = 0u;
  var compareRadius = 0.5;
  var litSum = 0.0;
  for (var sample = 0u; sample < rawTaps + compareTaps; sample++) {
    if (sample == rawTaps) {
      if (blockerCount == 0u) { return 1.0; }
      let span = max(view.splitPlanes[layer].z, 0.0);
      let wpt = max(view.splitPlanes[layer].y, 0.0);
      if (!(span > 0.0 && wpt > 0.0 && view.directionalShadowFilter.y >= 0.0 && view.directionalShadowFilter.z >= 0.0)) { return 1.0; }
      let worldDist = max(0.0, blockerDepth / f32(blockerCount) - biasedDepth) * span;
      compareRadius = max(0.5, clamp(worldDist * tan(view.directionalShadowFilter.y) / wpt, 0.0, view.directionalShadowFilter.z));
    }
    let raw = sample < rawTaps;
    let pt = PCSS_DISK_OFFSETS[select(sample - rawTaps, sample, raw)];
    let radius = select(compareRadius, rawRadius, raw);
    let offset = vec2<f32>(pt.x * cs - pt.y * sn, pt.x * sn + pt.y * cs) * radius;
    let texel = min(tileMax, max(vec2<i32>(1), baseTexel + vec2<i32>(round(offset))));
    let sampleUv = (vec2<f32>(texel) + vec2<f32>(0.5)) / sizeF;
    let planeDelta = max(0.0, dot(planeGradient, (sampleUv - tileUv) * sizeF));
    if (raw) {
      let rawDepth = textureLoad(shadowMap, texel, i32(layer), 0);
      let corrected = rawDepth - planeDelta;
      if (rawDepth > 0.0 && rawDepth <= 1.0 && corrected > biasedDepth) {
        blockerDepth += corrected;
        blockerCount += 1u;
      }
    } else {
      litSum += textureSampleCompareLevel(shadowMap, shadowSampler, sampleUv, i32(layer), max(0.0, biasedDepth + planeDelta));
    }
  }
  return litSum / f32(compareTaps);
}

fn sampleDirectionalShadowClip(lightClip : vec4<f32>, layer : u32, pixel : vec2<f32>) -> f32 {
  let projCoords = lightClip.xyz / lightClip.w;
  let tileUv = vec2<f32>(projCoords.x * 0.5 + 0.5, -projCoords.y * 0.5 + 0.5);
  let currentDepth = projCoords.z;
  if (!(tileUv.x >= 0.0 && tileUv.x <= 1.0 && tileUv.y >= 0.0 && tileUv.y <= 1.0 && currentDepth >= 0.0 && currentDepth <= 1.0)) { return 1.0; }
  let aspect = select(1.0, view.splitPlanes[3].w, view.splitPlanes[3].w > 0.0);
  let viewportScale = vec2<f32>(min(1.0, aspect), min(1.0, 1.0 / aspect));
  let uv = tileUv * viewportScale;
  let shadowLayer = i32(layer);
  let texel = vec2<f32>(1.0) / vec2<f32>(textureDimensions(shadowMap, 0));
  let profile = clamp(u32(round(view.directionalShadowFilter.x)), 1u, 8u);
  let adjustedDepth = currentDepth + view.cascadeMeta.y;
  if (profile == 4u || profile == 5u) { return sampleDirectionalPcss(tileUv, layer, adjustedDepth, vec2<f32>(0.0), profile); }
  if (profile == 7u) {
    if (view.splitPlanes[0].w < 0.5) { return sampleDirectionalSoftPcf(uv, shadowLayer, adjustedDepth, vec2<f32>(0.0), viewportScale); }
    return sampleShadow2dSoft(shadowMap, uv, shadowLayer, texel, adjustedDepth, viewportScale);
  }
  if (profile == 6u) {
    return sampleShadow2dVogel(shadowMap, uv, shadowLayer, texel * vec2<f32>(1.0, 1.0 / aspect) * max(1.0 + view.splitPlanes[2].w, 0.0), adjustedDepth, pixel, viewportScale, vec2<f32>(0.0));
  }
  if (profile == 1u) {
    if (view.splitPlanes[0].w > 0.5) { return sampleShadow2dNearest(shadowMap, uv, shadowLayer, adjustedDepth, viewportScale); }
    return directionalPlaneCompare(clamp(uv, texel, viewportScale - texel), shadowLayer, uv, adjustedDepth, vec2<f32>(0.0), viewportScale);
  }
  return sampleDirectionalSizedPcf(uv, shadowLayer, adjustedDepth, vec2<f32>(0.0), viewportScale, select(3u, 5u, profile == 3u));
}

fn screenDirectionalCascade(clip : vec4<f32>, layer : u32, pixel : vec2<f32>,
    depth : f32, depthDelta : vec2<f32>) -> f32 {
  let profile = u32(view.directionalShadowFilter.x);
  if (view.splitPlanes[3].w > 1.0001 ||
      (view.splitPlanes[3].w > 0.0 && view.splitPlanes[3].w < 0.9999) ||
      (profile == 7u && view.splitPlanes[0].w > 0.5)) {
    return sampleDirectionalShadowClip(clipFromShadowUv(clip), layer, pixel);
  }
  let projected = clip.xyz / clip.w;
  if (!(all(projected >= vec3<f32>(0.0)) && all(projected <= vec3<f32>(1.0)))) { return 1.0; }
  let matrix = screenToShadow.cascade[layer];
  let inverseTransition = screenToShadow.transition[layer];
  var gradient = receiverShadowGradient(matrix, clip, projected, depthDelta);
  let majorGradient = max(abs(gradient.x), abs(gradient.y));
  if (majorGradient * (screenToShadow.atlas.y * inverseTransition) > 10.0) {
    let coord = vec2<i32>(pixel);
    let extent = vec2<i32>(textureDimensions(sceneDepth));
    let reliable = vec2<f32>(
      receiverAxisDepthDelta(coord, vec2<i32>(1, 0), depth, extent),
      receiverAxisDepthDelta(coord, vec2<i32>(0, 1), depth, extent));
    gradient = receiverShadowGradient(matrix, clip, projected, reliable);
  }
  if (profile == 4u || profile == 5u || profile == 7u) {
    let texelGradient = select(vec2<f32>(0.0), gradient * screenToShadow.atlas.y, view.splitPlanes[0].w < 0.5);
    let reference = projected.z + view.cascadeMeta.y;
    if (profile == 7u) {
      return sampleDirectionalSoftPcf(projected.xy, i32(layer), reference, texelGradient, vec2<f32>(1.0));
    }
    return sampleDirectionalPcss(projected.xy, layer, reference, texelGradient, profile);
  }
  if (profile == 2u || profile == 3u) {
    let reference = projected.z + view.cascadeMeta.y;
    return sampleDirectionalSizedPcf(projected.xy, i32(layer), reference,
      gradient * screenToShadow.atlas.y, vec2<f32>(1.0), select(3u, 5u, profile == 3u));
  }
  let kernel = select(select(3u, 5u, profile == 6u), 1u, profile == 1u);
  let reference = max(projected.z, view.cascadeMeta.y);
  let visibility = projectionPcf(shadowMap, i32(layer), projected.xy, reference,
    inverseTransition, kernel, gradient);
  return visibility * visibility;
}

fn shadeDirectionalLayer(pixel : vec2<f32>, clip : vec4<f32>, first : u32, blend : f32,
    depthDelta : vec2<f32>) -> f32 {
  let samples = select(1u, 2u, blend > 0.0);
  var visibility = 0.0;
  for (var i = 0u; i < samples; i++) {
    let layer = first + i;
    visibility += select(1.0 - blend, blend, i != 0u) *
      screenDirectionalCascade(screenToShadow.cascade[layer] * clip, layer, pixel, clip.z, depthDelta);
  }
  return mix(1.0, visibility, 1.0 - view.splitPlanes[1].w);
}

fn shadeKnownCascade(pixel : vec2<f32>, depth : f32, clip : vec4<f32>, first : u32, count : u32,
    depthDelta : vec2<f32>) -> f32 {
  var blend = 0.0;
  if (first + 1u < count && view.cascadeMeta.z > 0.0 &&
      depth <= screenToShadow.clipBlendStarts[first]) {
    blend = directionalCascadeBlend(first, count, receiverViewDepth(pixel, depth, clip));
  }
  return shadeDirectionalLayer(pixel, clip, first, blend, depthDelta);
}

fn directionalVisibility(pixel : vec2<f32>, depth : f32) -> f32 {
  let clip = receiverClip(pixel, depth);
  var depthDelta = vec2<f32>(dpdxFine(depth), dpdyFine(depth));
  let count = u32(view.cascadeMeta.x);
  if (depth <= 0.0 || count == 0u) { return 1.0; }
  let edge = abs(depthDelta) >= vec2<f32>(depth * 0.25);
  if (any(edge)) {
    let coord = vec2<i32>(pixel);
    let extent = vec2<i32>(textureDimensions(sceneDepth));
    if (edge.x) { depthDelta.x = receiverAxisDepthDelta(coord, vec2<i32>(1, 0), depth, extent); }
    if (edge.y) { depthDelta.y = receiverAxisDepthDelta(coord, vec2<i32>(0, 1), depth, extent); }
  }
  if (screenToShadow.clipSplits.x < 0.0) {
    let viewDepth = receiverViewDepth(pixel, depth, clip);
    if (viewDepth > view.splitPlanes[count - 1u].x) { return 1.0; }
    let first = pickCascadeLayer(viewDepth, count);
    return shadeDirectionalLayer(pixel, clip, first, directionalCascadeBlend(first, count, viewDepth), depthDelta);
  }
  let split = screenToShadow.clipSplits;
  if (depth < split[count - 1u]) { return 1.0; }
  let first = select(0u, 1u, count > 1u && depth <= split.x) +
    select(0u, 1u, count > 2u && depth <= split.y) +
    select(0u, 1u, count > 3u && depth <= split.z);
  return shadeKnownCascade(pixel, depth, clip, first, count, depthDelta);
}

fn evaluateDirectionalEffects(in : FullscreenOutput) -> vec4<f32> {
  let pixel = vec2<i32>(in.position.xy);
  let depth = textureLoad(sceneDepth, pixel, 0);
  let valid = depth > 0.0;
  var shadow = 1.0;
  var ao = 1.0;
  if (screenToShadow.effects.x > 0.0) {
    shadow = directionalVisibility(in.position.xy, depth);
  }
  let contact = screenToShadow.effects.y > 0.0;
  let aoSource = screenToShadow.effects.w;
  if (aoSource == 1.0) {
    let surface = screenSsaoReconstruct(sceneDepth, pixel, depth);
    ao = screenSsaoResolvedDepth(SsaoVsOut(in.position, in.uv),
      vec4<f32>(surface.normal, -surface.position.z), valid);
    if (contact && valid && shadow > 0.0) {
      let hit = traceDirectionalContactShadow(
        screenSsaoRotateToWorld(surface.position) + view.cameraPos,
        screenSsaoRotateToWorld(surface.normal),
        pixel, screenToShadow.effects.z);
      shadow *= hit.visibility;
    }
  } else {
    if (aoSource == 2.0) {
      ao = screenAoResolvedAtPixel(pixel);
    }
    if (contact && valid && shadow > 0.0) {
      let fallback = depthSurfaceCameraFacing(view.worldViewProj, view.temporalProjection.z > 0.5);
      let surface = reconstructDepthSurface(sceneDepth, pixel, depth, view.inverseViewProj, fallback);
      let hit = traceDirectionalContactShadow(surface.position, surface.normal, pixel, screenToShadow.effects.z);
      shadow *= hit.visibility;
    }
  }
  return vec4<f32>(shadow, 1.0, 1.0, ao);
}

@fragment fn fs_main(in : FullscreenOutput) -> @location(0) f32 {
  return evaluateDirectionalEffects(in).r;
}

@fragment fn fs_directional_rgba(in : FullscreenOutput) -> @location(0) vec4<f32> {
  return evaluateDirectionalEffects(in);
}
`;

const ROUTE_A_PUNCTUAL_COMMON_WGSL = /* wgsl */ `
struct PunctualProjectionVertex {
  @builtin(position) position : vec4<f32>,
  @location(0) @interpolate(flat) lightSlot : u32,
};

@vertex fn vs_punctual(@builtin(vertex_index) index : u32,
    @builtin(instance_index) slot : u32) -> PunctualProjectionVertex {
  let clip = fullscreen_triangle(index).position;
  return PunctualProjectionVertex(vec4<f32>(clip.xy, 1.0, 1.0), slot);
}

// Reverse-Z shadow frustum proxy winding (forward-directional-shadow.wgsl).
const shadowFrustumTriangles = array<u32, 36>(
  0u, 2u, 1u, 1u, 2u, 3u, 4u, 5u, 6u, 5u, 7u, 6u,
  0u, 1u, 4u, 1u, 5u, 4u, 2u, 6u, 3u, 3u, 6u, 7u,
  0u, 4u, 2u, 2u, 4u, 6u, 1u, 3u, 5u, 3u, 7u, 5u,
);

@vertex fn vs_spot_volume(@builtin(vertex_index) index : u32,
    @builtin(instance_index) slot : u32) -> PunctualProjectionVertex {
  let corner = shadowFrustumTriangles[index];
  let tile = lights[slot].metadata.y & 3u;
  let shadowClip = vec4<f32>(f32(corner & 1u) * 2.0 - 1.0,
    f32((corner >> 1u) & 1u) * 2.0 - 1.0, f32(corner >> 2u), 1.0);
  let clip = screenToShadow.spotVolume[tile] * shadowClip;
  return PunctualProjectionVertex(clip, slot);
}

${WGSL_SPHERE_PROXY_TABLES}

@vertex fn vs_point_volume(@builtin(vertex_index) index : u32,
    @builtin(instance_index) slot : u32) -> PunctualProjectionVertex {
  let light = lights[slot];
  let n = SPHERE_PROXY[SPHERE_PROXY_TRIANGLES[index]];
  let world = light.position.xyz + (0.662 * inverseSqrt(max(light.position.w, 1e-12))) * n;
  let clip = view.worldViewProj * vec4<f32>(world, 1.0);
  return PunctualProjectionVertex(clip, slot);
}

fn punctualRangeReaches(lightPos : vec3<f32>, worldPos : vec3<f32>, invRangeSquared : f32) -> bool {
  let toLight = lightPos - worldPos;
  let dSquared = max(dot(toLight, toLight), 1e-4);
  return !(dSquared * invRangeSquared >= 1.0);
}

fn spotConeReaches(lightPos : vec3<f32>, lightDir : vec3<f32>, cosInner : f32, cosOuter : f32,
    worldPos : vec3<f32>) -> bool {
  let l = normalize(lightPos - worldPos);
  let cosTheta = dot(l, -normalize(lightDir));
  return smoothstep(cosOuter, max(cosInner, cosOuter + 1e-5), cosTheta) > 0.0;
}

struct PunctualReceiver {
  clip : vec4<f32>,
  position : vec3<f32>,
  covered : bool,
};

fn punctualReceiver(in : PunctualProjectionVertex, light : DirectLightSlot) -> PunctualReceiver {
  let depth = textureLoad(sceneDepth, vec2<i32>(in.position.xy), 0);
  if (depth <= 0.0) { return PunctualReceiver(vec4<f32>(0.0), vec3<f32>(0.0), false); }
  let clip = receiverClip(in.position.xy, depth);
  let homogeneous = view.inverseViewProj * clip;
  let position = homogeneous.xyz / homogeneous.w;
  return PunctualReceiver(clip, position,
    punctualRangeReaches(light.position.xyz, position, light.position.w));
}

fn spotReceiver(in : PunctualProjectionVertex, light : DirectLightSlot) -> PunctualReceiver {
  var receiver = punctualReceiver(in, light);
  if (!receiver.covered) { return receiver; }
  receiver.covered = spotConeReaches(light.position.xyz, light.direction.xyz,
    light.colorTimesIntensity.w, light.direction.w, receiver.position);
  return receiver;
}
`;

const ROUTE_A_POINT_FRAGMENTS_WGSL = /* wgsl */ `
fn sampleShadowCubeVogel(lightLocal : vec3<f32>, layer : i32, depthRef : f32,
    kernelSize : f32, pixel : vec2<f32>) -> f32 {
  let radius = max(0.0, (kernelSize - 1.0) * 0.5);
  if (radius == 0.0) {
    return textureSampleCompareLevel(pointShadowMap, shadowSampler, lightLocal, layer, depthRef);
  }
  let direction = normalize(lightLocal);
  let tangent = normalize(cross(direction,
    select(vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(0.0, 1.0, 0.0), abs(direction.x) > abs(direction.z))));
  let bitangent = cross(direction, tangent);
  let texel = radius / f32(textureDimensions(pointShadowMap).x);
  let rot = shadowVogelRotation(pixel);
  var lit = 0.0;
  for (var i = 0u; i < 5u; i++) {
    let pt = SHADOW_VOGEL_OFFSETS[i];
    let off = vec2<f32>(pt.x * rot.x - pt.y * rot.y, pt.x * rot.y + pt.y * rot.x);
    lit += textureSampleCompareLevel(pointShadowMap, shadowSampler,
      direction + (tangent * off.x + bitangent * off.y) * texel, layer, depthRef);
  }
  return lit * 0.2;
}

fn pointShadowVisibility(worldPos : vec3<f32>, layer : i32, near : f32, far : f32, depthBias : f32,
    shadowControls : vec4<f32>, shadowPosition : vec3<f32>, pixel : vec2<f32>) -> f32 {
  let constantBias = shadowControls.y > 0.5;
  let lightLocal = worldPos - shadowPosition;
  let absV = abs(lightLocal);
  let largest = max(absV.x, max(absV.y, absV.z));
  if (constantBias && !(largest >= near && largest <= far)) { return 1.0; }
  let largestAxis = max(largest - select(depthBias, 0.0, constantBias), near);
  let denom = max(largestAxis * (far - near), 1e-6);
  let depthRef = clamp(near * (far - largestAxis) / denom, 0.0, 1.0) + select(0.0, depthBias, constantBias);
  var direction = lightLocal;
  if (shadowControls.w == 1.0) {
    let size = f32(textureDimensions(pointShadowMap).x);
    let ratio = lightLocal / max(largest, 1e-6);
    let snapped = (floor((ratio * 0.5 + vec3<f32>(0.5)) * size) + vec3<f32>(0.5)) / size * 2.0 - vec3<f32>(1.0);
    direction = select(snapped, ratio, abs(ratio) >= vec3<f32>(1.0));
  }
  let factor = sampleShadowCubeVogel(direction, layer, depthRef,
    select(shadowControls.x, 1.0, shadowControls.w == 1.0), pixel);
  return mix(1.0, factor, shadowControls.z);
}

fn pointProjection(pixel : vec2<f32>, light : DirectLightSlot, receiver : PunctualReceiver,
    basic : bool) -> vec4<f32> {
  let layer = i32(light.metadata.y & 3u);
  let shadow = shadowParams[layer];
  let controls = shadowParams[4 + layer];
  let visibility = pointShadowVisibility(receiver.position, layer, shadow.x, shadow.y, shadow.z,
    vec4<f32>(select(controls.x, 1.0, basic), controls.yzw), shadowParams[12 + layer].xyz, pixel);
  return vec4<f32>(mix(1.0, visibility, screenToShadow.pointFade[layer]));
}

@fragment fn fs_point(in : PunctualProjectionVertex) -> @location(0) vec4<f32> {
  let light = lights[in.lightSlot];
  let receiver = punctualReceiver(in, light);
  if (!receiver.covered) { discard; }
  return pointProjection(in.position.xy, light, receiver, false);
}

@fragment fn fs_point_basic(in : PunctualProjectionVertex) -> @location(0) vec4<f32> {
  let light = lights[in.lightSlot];
  let receiver = punctualReceiver(in, light);
  if (!receiver.covered) { discard; }
  return pointProjection(in.position.xy, light, receiver, true);
}
`;

function buildRouteASpotFragmentsWgsl(withShadowParams: boolean): string {
  const fullFilterExpr = withShadowParams
    ? 'shadowParams[8 + tile]'
    : 'spotDefaultShadowParams(light.metadata.x)';
  return /* wgsl */ `
fn spotDefaultShadowParams(metadata : u32) -> vec4<f32> {
  return vec4<f32>(f32(max((metadata >> 8u) & 0xffu, 1u)), 0.0, 6.0, 1.0);
}

fn spotShadowVisibilityAtClip(splane : vec4<f32>, tile : i32, depthBias : f32,
    shadowControls : vec4<f32>, shadowIntensity : f32, pixel : vec2<f32>, grad : vec2<f32>) -> f32 {
  let invW = select(1.0 / splane.w, 0.0, abs(splane.w) < 1e-6);
  let clipUv = splane.xy * invW * vec2<f32>(0.5, -0.5) + 0.5;
  let depthRef = splane.z * invW;
  if (!(clipUv.x >= 0.0 && clipUv.x <= 1.0 && clipUv.y >= 0.0 && clipUv.y <= 1.0 && depthRef >= 0.0 && depthRef <= 1.0)) {
    return 1.0;
  }
  let aspect = max(shadowControls.w, 1e-6);
  let viewportScale = vec2<f32>(min(1.0, aspect), min(1.0, 1.0 / aspect));
  let uv = clipUv * viewportScale;
  let useGrad = shadowControls.y <= 0.5;
  let effGrad = select(vec2<f32>(0.0), grad, useGrad);
  let texel = vec2<f32>(1.0) / vec2<f32>(textureDimensions(spotShadowMap, 0));
  let texelDz = max(abs(effGrad.x) * texel.x, abs(effGrad.y) * texel.y);
  let slopeBias = select(0.0, max(2.0 * texelDz, 0.00015), useGrad);
  let biasedDepth = clamp(depthRef + depthBias + slopeBias, 0.0, 1.0);
  var shadowFactor = 1.0;
  if (shadowControls.z == 1.0) {
    shadowFactor = sampleShadow2dNearest(spotShadowMap, uv, tile, biasedDepth, viewportScale);
  } else if (shadowControls.z == 7.0) {
    shadowFactor = sampleShadow2dSoft(spotShadowMap, uv, tile, texel, biasedDepth, viewportScale);
  } else {
    shadowFactor = sampleShadow2dPunctual(spotShadowMap, uv, tile, texel * vec2<f32>(1.0, 1.0 / aspect),
      biasedDepth, shadowControls.x, pixel, viewportScale, effGrad);
  }
  return mix(1.0, shadowFactor, clamp(shadowIntensity, 0.0, 1.0));
}

fn spotVisibility(pixel : vec2<f32>, light : DirectLightSlot, receiver : PunctualReceiver,
    tile : i32, filterParams : vec4<f32>) -> vec4<f32> {
  let matrix = screenToShadow.spot[u32(tile)];
  let clip = matrix * receiver.clip;
  let coord = vec2<i32>(pixel);
  let extent = vec2<i32>(textureDimensions(sceneDepth));
  let depthDelta = vec2<f32>(
    receiverAxisDepthDelta(coord, vec2<i32>(1, 0), receiver.clip.z, extent),
    receiverAxisDepthDelta(coord, vec2<i32>(0, 1), receiver.clip.z, extent));
  let projected = clip.xyz / select(clip.w, 1.0, abs(clip.w) < 1e-6);
  let grad = receiverShadowGradient(matrix, clip, projected, depthDelta);
  let intensity = light.auxiliary.z * screenToShadow.spotFade[tile];
  return vec4<f32>(spotShadowVisibilityAtClip(clipFromShadowUv(clip),
    tile, light.auxiliary.x, filterParams, intensity, pixel, grad));
}

@fragment fn fs_spot(in : PunctualProjectionVertex) -> @location(0) vec4<f32> {
  let light = lights[in.lightSlot];
  let receiver = spotReceiver(in, light);
  if (!receiver.covered) { discard; }
  let tile = i32(light.metadata.y & 3u);
  return spotVisibility(in.position.xy, light, receiver, tile, ${fullFilterExpr});
}

@fragment fn fs_spot_compact(in : PunctualProjectionVertex) -> @location(0) vec4<f32> {
  let light = lights[in.lightSlot];
  let receiver = spotReceiver(in, light);
  if (!receiver.covered) { discard; }
  let tile = i32(light.metadata.y & 3u);
  return spotVisibility(in.position.xy, light, receiver, tile, spotDefaultShadowParams(light.metadata.x));
}

@fragment fn fs_spot_gather(in : PunctualProjectionVertex) -> @location(0) vec4<f32> {
  let light = lights[in.lightSlot];
  let receiver = spotReceiver(in, light);
  if (!receiver.covered) { discard; }
  let tile = i32(light.metadata.y & 3u);
  let clip = screenToShadow.spot[u32(tile)] * receiver.clip;
  let projected = clip.xyz / clip.w;
  if (!(all(projected >= vec3<f32>(0.0)) && all(projected <= vec3<f32>(1.0)))) { return vec4<f32>(1.0); }
  let footprint = projected.xy * screenToShadow.atlas.z - 0.5;
  let phase = fract(footprint);
  let center = (floor(footprint) + 1.0) * screenToShadow.atlas.w;
  let depth = projected.z + light.auxiliary.x;
  let top = projectionRow(
    textureGatherCompare(spotShadowMap, shadowSampler, center, tile, depth, vec2<i32>(-1, -1)),
    textureGatherCompare(spotShadowMap, shadowSampler, center, tile, depth, vec2<i32>(1, -1)), phase.x);
  let bottom = projectionRow(
    textureGatherCompare(spotShadowMap, shadowSampler, center, tile, depth, vec2<i32>(-1, 1)),
    textureGatherCompare(spotShadowMap, shadowSampler, center, tile, depth, vec2<i32>(1, 1)), phase.x);
  let visibility = (top.x * (1.0 - phase.y) + top.y + bottom.x + bottom.y * phase.y) * (1.0 / 9.0);
  return vec4<f32>(mix(1.0, visibility, light.auxiliary.z * screenToShadow.spotFade[tile]));
}
`;
}

interface RouteALayoutFlags {
  readonly point: boolean;
  readonly spot: boolean;
  readonly punctual: boolean;
  readonly shadowParams: boolean;
}

function resolveRouteALayoutFlags(
  options: ForwardDirectionalShadowRouteAWgslOptions = {},
): RouteALayoutFlags {
  const point = options.point !== false;
  const spot = options.spot !== false;
  const punctual = options.punctual !== false && (point || spot);
  const shadowParams = (options.shadowParams !== false && (point || spot)) || (punctual && point);
  return { point, spot, punctual, shadowParams };
}

/** Builds standalone authoritative Route A `#5368` projection WGSL matching `7122a08ab8~1:forward-directional-shadow.wgsl`. */
export function buildForwardDirectionalShadowRouteAWgsl(
  options: ForwardDirectionalShadowRouteAWgslOptions = {},
): string {
  const {
    point: withPoint,
    spot: withSpot,
    punctual: withPunctual,
    shadowParams: withShadowParams,
  } = resolveRouteALayoutFlags(options);

  const bindings = [
    '@group(0) @binding(0) var<uniform> view : RouteAView;',
    '@group(0) @binding(3) var shadowMap : texture_depth_2d_array;',
    '@group(0) @binding(4) var shadowSampler : sampler_comparison;',
    ...(withPoint ? ['@group(0) @binding(5) var pointShadowMap : texture_depth_cube_array;'] : []),
    ...(withShadowParams
      ? ['@group(0) @binding(6) var<uniform> shadowParams : array<vec4<f32>, 16>;']
      : []),
    '@group(0) @binding(7) var<uniform> shadowCasterCascade : array<vec4<f32>, 4>;',
    ...(withSpot ? ['@group(0) @binding(8) var spotShadowMap : texture_depth_2d_array;'] : []),
    '@group(0) @binding(14) var<uniform> screenSsao : ScreenSsaoUniform;',
    '@group(0) @binding(16) var ssaoFurthestDepth : texture_2d<f32>;',
    '@group(1) @binding(0) var sceneDepth : texture_depth_2d;',
    '@group(1) @binding(1) var<uniform> screenToShadow : ScreenToShadow;',
    ...(withPunctual
      ? ['@group(1) @binding(2) var<storage, read> lights : array<DirectLightSlot>;']
      : []),
    '@group(1) @binding(3) var projectionDepthSampler : sampler;',
  ].join('\n');

  return [
    ROUTE_A_FULLSCREEN_AND_DEPTH_WGSL,
    ROUTE_A_STRUCTS_AND_INLINE_SSAO_WGSL,
    bindings,
    ROUTE_A_DIRECTIONAL_AND_CONTACT_WGSL,
    ...(withPunctual ? [ROUTE_A_PUNCTUAL_COMMON_WGSL] : []),
    ...(withPunctual && withPoint ? [ROUTE_A_POINT_FRAGMENTS_WGSL] : []),
    ...(withPunctual && withSpot ? [buildRouteASpotFragmentsWgsl(withShadowParams)] : []),
  ].join('\n');
}

export const WGSL_FORWARD_DIRECTIONAL_SHADOW_ROUTE_A = buildForwardDirectionalShadowRouteAWgsl();

export interface ForwardDirectionalShadowRouteABindGroupLayouts {
  readonly group0: readonly KernelBindGroupLayoutEntry[];
  readonly group1: readonly KernelBindGroupLayoutEntry[];
}

/** Explicit `KernelBindGroupLayoutEntry` arrays matching `7122a08ab8~1:forward-directional-shadow.wgsl`. */
export function buildForwardDirectionalShadowRouteALayouts(
  options: ForwardDirectionalShadowRouteAWgslOptions = {},
): ForwardDirectionalShadowRouteABindGroupLayouts {
  const f = resolveRouteALayoutFlags(options);
  const group0: KernelBindGroupLayoutEntry[] = [
    { binding: 0, buffer: { type: 'uniform' } },
    { binding: 3, texture: { sampleType: 'depth', viewDimension: '2d-array' } },
    { binding: 4, sampler: { type: 'comparison' } },
  ];
  if (f.point)
    group0.push({ binding: 5, texture: { sampleType: 'depth', viewDimension: 'cube-array' } });
  if (f.shadowParams) group0.push({ binding: 6, buffer: { type: 'uniform' } });
  group0.push({ binding: 7, buffer: { type: 'uniform' } });
  if (f.spot)
    group0.push({ binding: 8, texture: { sampleType: 'depth', viewDimension: '2d-array' } });
  group0.push(
    { binding: 14, buffer: { type: 'uniform' } },
    { binding: 16, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
  );
  const group1: KernelBindGroupLayoutEntry[] = [
    { binding: 0, texture: { sampleType: 'depth', viewDimension: '2d' } },
    { binding: 1, buffer: { type: 'uniform', minBindingSize: SCREEN_TO_SHADOW_UBO_BYTES } },
  ];
  if (f.punctual) group1.push({ binding: 2, buffer: { type: 'read-only-storage' } });
  group1.push({ binding: 3, sampler: { type: 'non-filtering' } });
  return { group0, group1 };
}

const ROUTE_A_FALLBACK_SHADOW_PARAMS_BYTES = new Uint8Array(256);
const ROUTE_A_TEX_USAGE_DEPTH_FALLBACK = 0x04 | 0x10; // TEXTURE_BINDING | RENDER_ATTACHMENT
const ROUTE_A_BUF_USAGE_LIGHTS_FALLBACK = 0x80 | 0x08; // STORAGE | COPY_DST

export interface ForwardDirectionalShadowRouteAShaders {
  readonly directionalR8Bounded: ShaderProgramId;
  readonly directionalR8Fullscreen: ShaderProgramId;
  readonly directionalRgbaBounded: ShaderProgramId;
  readonly directionalRgbaFullscreen: ShaderProgramId;
  readonly projectionDepthSampler: SamplerId;
  readonly layoutFlags: RouteALayoutFlags;
  readonly fallbackDepth2dArray: TextureId;
  readonly fallbackDepthCubeArray?: TextureId | undefined;
  readonly fallbackLightsBuffer?: BufferId | undefined;
  uploadPunctualLights?(bytes: Uint8Array): BufferId | undefined;
  getPunctualShader(
    vertexEntry: 'vs_punctual' | 'vs_point_volume' | 'vs_spot_volume',
    fragmentEntry: 'fs_point' | 'fs_point_basic' | 'fs_spot' | 'fs_spot_compact' | 'fs_spot_gather',
    channel: number,
    volume: 'front' | 'back' | undefined,
    reflected: boolean,
    depthFormat: GPUTextureFormat,
  ): ShaderProgramId;
  dispose(): void;
}

/** Registers Route A `#5368` directional + lazy punctual shaders with Reverse-Z depth-bounds culling and per-channel `writeMask`. */
export function createForwardDirectionalShadowRouteAShaders(
  assets: KernelAssetApi,
  options: ForwardDirectionalShadowRouteAWgslOptions & {
    readonly depthFormat?: GPUTextureFormat | undefined;
  } = {},
): Result<ForwardDirectionalShadowRouteAShaders, KernelError> {
  const depthFormat: GPUTextureFormat = options.depthFormat ?? 'depth32float';
  const layoutFlags = resolveRouteALayoutFlags(options);
  const code = buildForwardDirectionalShadowRouteAWgsl(options);
  const layouts = buildForwardDirectionalShadowRouteALayouts(options);

  const registerDir = (format: 'r8unorm' | 'rgba8unorm', drawFullscreen: boolean, label: string) =>
    assets.registerShaderProgram({
      code,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: format === 'r8unorm' ? 'fs_main' : 'fs_directional_rgba',
      layoutFamilyId: 0,
      bindGroupLayouts: [layouts.group0, layouts.group1],
      colorTargets: [{ format, writeMask: selectDirectionalWriteMask(format) }],
      depthStencil: {
        format: depthFormat,
        depthWriteEnabled: false,
        depthCompare: selectDirectionalDepthCompare(drawFullscreen),
      },
      label,
    });

  const r8Bounded = registerDir('r8unorm', false, 'forward-directional-shadow.r8-bounded');
  if (!r8Bounded.ok) return r8Bounded;
  const r8Full = registerDir('r8unorm', true, 'forward-directional-shadow.r8-fullscreen');
  if (!r8Full.ok) return r8Full;
  const rgbaBounded = registerDir('rgba8unorm', false, 'forward-directional-shadow.rgba-bounded');
  if (!rgbaBounded.ok) return rgbaBounded;
  const rgbaFull = registerDir('rgba8unorm', true, 'forward-directional-shadow.rgba-fullscreen');
  if (!rgbaFull.ok) return rgbaFull;

  const depthSampRes = assets.createSampler({
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    magFilter: 'nearest',
    minFilter: 'nearest',
    label: 'forward-directional-shadow.depth-nonfilter',
  });
  if (!depthSampRes.ok) return depthSampRes;

  const fallback2dRes = assets.createTexture({
    width: 1,
    height: 1,
    arrayLayerCount: 2,
    format: TEXTURE_FORMAT_DEPTH32_FLOAT,
    usage: ROUTE_A_TEX_USAGE_DEPTH_FALLBACK,
    label: 'forward-directional-shadow.fallback-depth-2d-array',
  });
  if (!fallback2dRes.ok) return fallback2dRes;

  let fallbackCubeId: TextureId | undefined;
  if (layoutFlags.point) {
    const cubeRes = assets.createTexture({
      width: 1,
      height: 1,
      arrayLayerCount: 6,
      format: TEXTURE_FORMAT_DEPTH32_FLOAT,
      usage: ROUTE_A_TEX_USAGE_DEPTH_FALLBACK,
      label: 'forward-directional-shadow.fallback-depth-cube-array',
    });
    if (!cubeRes.ok) return cubeRes;
    fallbackCubeId = cubeRes.value;
  }

  let fallbackLightsId: BufferId | undefined;
  let lightsBufId: BufferId | undefined;
  let lightsBufCap = 0;
  if (layoutFlags.punctual) {
    const bufRes = assets.createBuffer(
      {
        size: 5120,
        usage: ROUTE_A_BUF_USAGE_LIGHTS_FALLBACK,
        label: 'forward-directional-shadow.fallback-lights',
      },
      new Uint8Array(5120),
    );
    if (!bufRes.ok) return bufRes;
    fallbackLightsId = bufRes.value;
    lightsBufId = bufRes.value;
    lightsBufCap = 5120;
  }

  const punctualCache = new Map<string, ShaderProgramId>();

  return ok({
    directionalR8Bounded: r8Bounded.value,
    directionalR8Fullscreen: r8Full.value,
    directionalRgbaBounded: rgbaBounded.value,
    directionalRgbaFullscreen: rgbaFull.value,
    projectionDepthSampler: depthSampRes.value,
    layoutFlags,
    fallbackDepth2dArray: fallback2dRes.value,
    fallbackDepthCubeArray: fallbackCubeId,
    fallbackLightsBuffer: fallbackLightsId,
    uploadPunctualLights(bytes) {
      if (
        !layoutFlags.punctual ||
        bytes.byteLength === 0 ||
        typeof assets.writeBuffer !== 'function'
      ) {
        return lightsBufId;
      }
      if (lightsBufId === undefined || bytes.byteLength > lightsBufCap) {
        const nextCap = Math.max(bytes.byteLength, 5120);
        const res = assets.createBuffer({
          size: nextCap,
          usage: ROUTE_A_BUF_USAGE_LIGHTS_FALLBACK,
          label: 'forward-directional-shadow.punctual-lights',
        });
        if (!res.ok) return lightsBufId;
        if (lightsBufId !== undefined && lightsBufId !== fallbackLightsId) {
          assets.destroyBuffer(lightsBufId);
        }
        lightsBufId = res.value;
        lightsBufCap = nextCap;
      }
      assets.writeBuffer(lightsBufId, 0, bytes);
      return lightsBufId;
    },
    getPunctualShader(vertexEntry, fragmentEntry, channel, volume, reflected, activeDepthFormat) {
      const writeMask = selectPunctualWriteMask(channel);
      const cullMode = selectPunctualCullMode(volume, reflected);
      const depthCompare = selectPunctualDepthCompare(volume);
      const key = `${vertexEntry}:${fragmentEntry}:${writeMask}:${cullMode}:${depthCompare}:${activeDepthFormat}`;
      const existing = punctualCache.get(key);
      if (existing !== undefined) return existing;
      const res = assets.registerShaderProgram({
        code,
        vertexEntryPoint: vertexEntry,
        fragmentEntryPoint: fragmentEntry,
        layoutFamilyId: 0,
        bindGroupLayouts: [layouts.group0, layouts.group1],
        colorTargets: [{ format: 'rgba8unorm', writeMask }],
        cullMode,
        depthStencil: {
          format: activeDepthFormat,
          depthWriteEnabled: false,
          depthCompare,
        },
        label: `forward-shadow-${fragmentEntry}-${writeMask}`,
      });
      if (!res.ok) return 0 as ShaderProgramId;
      punctualCache.set(key, res.value);
      return res.value;
    },
    dispose() {
      assets.destroyShaderProgram(r8Bounded.value);
      assets.destroyShaderProgram(r8Full.value);
      assets.destroyShaderProgram(rgbaBounded.value);
      assets.destroyShaderProgram(rgbaFull.value);
      for (const id of punctualCache.values()) assets.destroyShaderProgram(id);
      punctualCache.clear();
      assets.destroySampler(depthSampRes.value);
      assets.destroyTexture(fallback2dRes.value);
      if (fallbackCubeId !== undefined) assets.destroyTexture(fallbackCubeId);
      if (lightsBufId !== undefined && lightsBufId !== fallbackLightsId) {
        assets.destroyBuffer(lightsBufId);
      }
      if (fallbackLightsId !== undefined) assets.destroyBuffer(fallbackLightsId);
    },
  });
}

export interface ForwardDirectionalShadowRouteAPassInput {
  readonly admission: Extract<ForwardShadowAdmission, { mode: 'screen' }>;
  readonly depth: KernelGraphTextureHandle;
  readonly directionalShadowMap?: KernelGraphTextureHandle | undefined;
  readonly spotShadowMap?: KernelGraphTextureHandle | undefined;
  readonly pointShadowMap?: KernelGraphTextureHandle | undefined;
  readonly aoTexture?: KernelGraphTextureHandle | undefined;
  readonly hzbTexture?: KernelGraphTextureHandle | undefined;
  readonly shadowSampler: SamplerId;
  readonly shaders: ForwardDirectionalShadowRouteAShaders;
  readonly lightsBuffer?: BufferId | undefined;
  readonly prepareViewUniforms: (
    frame: KernelStandardPipelineFrame,
    packer: ScreenToShadowPacker,
  ) => {
    readonly viewBytes: Uint8Array;
    readonly casterBytes: Uint8Array;
    readonly ssaoBytes: Uint8Array;
    readonly shadowParamsBytes?: Uint8Array | undefined;
    readonly lightsBuffer?: BufferId | undefined;
    readonly cascadeCount: number;
    readonly plan?: ForwardPunctualPlanResult | undefined;
    readonly hasDirectional?: boolean | undefined;
    readonly hasContact?: boolean | undefined;
    readonly hasAo?: boolean | undefined;
    readonly gatherSpot?: boolean | undefined;
    readonly spotMode?: false | 'uniform' | 'compact' | undefined;
  };
  readonly targets?: KernelPipelineTargets | undefined;
  readonly hasStencil?: boolean | undefined;
}

function selectRouteADirectionalShader(
  shaders: ForwardDirectionalShadowRouteAShaders,
  format: 'r8unorm' | 'rgba8unorm',
  drawFullscreen: boolean,
): ShaderProgramId {
  if (format === 'r8unorm') {
    return drawFullscreen ? shaders.directionalR8Fullscreen : shaders.directionalR8Bounded;
  }
  return drawFullscreen ? shaders.directionalRgbaFullscreen : shaders.directionalRgbaBounded;
}

function selectRouteAPunctualEntryPoints(
  item: ForwardShadowLightPlanItem,
  gatherSpot: boolean,
  spotMode: false | 'uniform' | 'compact' | undefined,
  volume: 'front' | 'back' | undefined,
) {
  const vertexEntry =
    volume === undefined
      ? ('vs_punctual' as const)
      : item.kind === 'point'
        ? ('vs_point_volume' as const)
        : ('vs_spot_volume' as const);
  const vertexCount = volume === undefined ? 3 : item.kind === 'point' ? 60 : 36;
  if (item.kind === 'point') {
    return {
      vertexEntry,
      fragmentEntry: (item.shadowFilter === 1 ? 'fs_point_basic' : 'fs_point') as
        | 'fs_point'
        | 'fs_point_basic',
      vertexCount,
    };
  }
  const fragmentEntry = gatherSpot
    ? ('fs_spot_gather' as const)
    : spotMode === 'compact'
      ? ('fs_spot_compact' as const)
      : ('fs_spot' as const);
  return { vertexEntry, fragmentEntry, vertexCount };
}

type RouteARasterDesc = Parameters<
  KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>['addRasterPass']
>[1];
type RouteARasterPass = Parameters<RouteARasterDesc['encode']>[0];
type RouteAPassResources = Parameters<NonNullable<RouteARasterDesc['prepare']>>[1];
type RouteATexView = ReturnType<KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>['view']>;

function collectRouteAPassReads(
  depthView: RouteATexView,
  input: ForwardDirectionalShadowRouteAPassInput,
  aoSourceTex: KernelGraphTextureHandle | undefined,
): (KernelGraphTextureHandle | RouteATexView)[] {
  const reads: (KernelGraphTextureHandle | RouteATexView)[] = [depthView];
  if (input.directionalShadowMap !== undefined) reads.push(input.directionalShadowMap);
  if (input.spotShadowMap !== undefined) reads.push(input.spotShadowMap);
  if (input.pointShadowMap !== undefined) reads.push(input.pointShadowMap);
  if (aoSourceTex !== undefined) reads.push(aoSourceTex);
  return reads;
}

interface RouteAPassState {
  group0Bg: number;
  group1Bg: number;
  cascadeCount: number;
  plan: ForwardPunctualPlanResult | undefined;
  hasDirectional: boolean;
  drawFullscreen: boolean;
  gatherSpot: boolean;
  spotMode: false | 'uniform' | 'compact' | undefined;
}

function encodeRouteAPunctualDraws(
  pass: RouteARasterPass,
  frame: KernelStandardPipelineFrame,
  input: ForwardDirectionalShadowRouteAPassInput,
  packer: ScreenToShadowPacker,
  corners: Float64Array,
  state: RouteAPassState,
): void {
  const { admission, shaders } = input;
  const plan = state.plan;
  if (plan === undefined || plan.lights.length === 0) return;
  const reflected = isCameraReflected(frame.camera);
  for (const item of plan.lights) {
    const light = frame.lights?.[item.slot];
    if (light === undefined) continue;
    const spotVol = item.kind === 'spot' ? packer.spotVolumes[item.spotAtlasTile] : undefined;
    const rect =
      spotVol !== undefined
        ? computeSpotShadowBounds(spotVol, corners, admission.width, admission.height)
        : computePointShadowBounds(
            light.position ?? [0, 0, 0],
            light.range ?? 10,
            frame.camera.viewProj,
            admission.width,
            admission.height,
          );
    if (rect === undefined) continue;
    const entries = selectRouteAPunctualEntryPoints(
      item,
      state.gatherSpot,
      state.spotMode,
      rect.volume,
    );
    const pShader = shaders.getPunctualShader(
      entries.vertexEntry,
      entries.fragmentEntry,
      item.channel,
      rect.volume,
      reflected,
      input.depth.format,
    );
    if (pShader === 0) continue;
    pass.setScissor(rect.x, rect.y, rect.width, rect.height);
    const maxD = rect.volume !== undefined ? 1 : rect.depth;
    pass.setViewport(0, 0, admission.width, admission.height, 0, maxD);
    pass.setShaderPipeline(pShader);
    pass.setBindGroup(0, state.group0Bg as BindingSetId);
    pass.setBindGroup(1, state.group1Bg as BindingSetId);
    pass.draw(entries.vertexCount, 1, 0, item.slot);
  }
}

function bindRouteAPassGroups(
  frame: KernelStandardPipelineFrame,
  res: RouteAPassResources,
  input: ForwardDirectionalShadowRouteAPassInput,
  prepared: ReturnType<ForwardDirectionalShadowRouteAPassInput['prepareViewUniforms']>,
  packer: ScreenToShadowPacker,
  depthView: RouteATexView,
  aoSourceTex: KernelGraphTextureHandle | undefined,
): { readonly group0Bg: number; readonly group1Bg: number } {
  const { shaders } = input;
  const { layoutFlags } = shaders;
  const viewSlice = res.writeUniform(prepared.viewBytes);
  const casterSlice = res.writeUniform(prepared.casterBytes);
  const ssaoSlice = res.writeUniform(prepared.ssaoBytes);
  const s2sSlice = res.writeUniform(packer.bytes);

  const b0 = res.beginBindingSet();
  const bindArr = (
    slot: number,
    ref: KernelGraphTextureHandle | undefined,
    fb: TextureId | undefined,
    dim: '2d-array' | 'cube-array',
  ): void => {
    if (ref !== undefined) {
      if (typeof b0.bindTextureView === 'function' && typeof res.texture === 'function') {
        b0.bindTextureView(slot, res.texture(ref), { dimension: dim });
      } else res.bindTexture(b0, slot, ref);
      return;
    }
    if (fb === undefined) return;
    if (typeof b0.bindTextureView === 'function') b0.bindTextureView(slot, fb, { dimension: dim });
    else b0.bindTexture(slot, fb);
  };
  b0.bindUniformSlice(0, viewSlice.offset, viewSlice.length);
  bindArr(3, input.directionalShadowMap, shaders.fallbackDepth2dArray, '2d-array');
  b0.bindSampler(4, input.shadowSampler);
  if (layoutFlags.point) {
    bindArr(5, input.pointShadowMap, shaders.fallbackDepthCubeArray, 'cube-array');
  }
  if (layoutFlags.shadowParams) {
    const sp = res.writeUniform(prepared.shadowParamsBytes ?? ROUTE_A_FALLBACK_SHADOW_PARAMS_BYTES);
    b0.bindUniformSlice(6, sp.offset, sp.length);
  }
  b0.bindUniformSlice(7, casterSlice.offset, casterSlice.length);
  if (layoutFlags.spot) bindArr(8, input.spotShadowMap, shaders.fallbackDepth2dArray, '2d-array');
  b0.bindUniformSlice(14, ssaoSlice.offset, ssaoSlice.length);
  if (aoSourceTex !== undefined) res.bindTexture(b0, 16, aoSourceTex);
  else b0.bindTexture(16, frame.defaultWhiteTexture);
  const group0Bg = b0.finish();

  const b1 = res.beginBindingSet();
  res.bindTexture(b1, 0, depthView);
  b1.bindUniformSlice(1, s2sSlice.offset, s2sSlice.length);
  if (layoutFlags.punctual) {
    const lightsBuf = prepared.lightsBuffer ?? input.lightsBuffer ?? shaders.fallbackLightsBuffer;
    if (lightsBuf !== undefined) b1.bindBuffer(2, lightsBuf, 0);
  }
  b1.bindSampler(3, shaders.projectionDepthSampler);
  return { group0Bg, group1Bg: b1.finish() };
}

/** Installs the authoritative Route A `forward-directional-shadow` pass into `builder`. */
export function addForwardDirectionalShadowRouteAPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  input: ForwardDirectionalShadowRouteAPassInput,
): Result<KernelGraphTextureHandle, KernelError> {
  const { admission, shaders } = input;
  const hasDir = admission.directional !== false;
  const aoTex =
    admission.ambientOcclusion === true || admission.format === 'rgba8unorm'
      ? (input.hzbTexture ?? input.aoTexture)
      : undefined;
  const full =
    admission.contact === true || (admission.ambientOcclusion === true && aoTex !== undefined);
  const neutral = !hasDir && !full && admission.punctual === undefined;

  const outRes = builder.createTexture(FORWARD_DIRECTIONAL_SHADOW_PASS, {
    format: admission.format,
    width: neutral ? 1 : admission.width,
    height: neutral ? 1 : admission.height,
  });
  if (!outRes.ok) return outRes;

  if (neutral) {
    const clearRes = builder.addRasterPass(FORWARD_DIRECTIONAL_SHADOW_PASS, {
      colorAttachments: [
        { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [1, 1, 1, 1] },
      ],
      encode() {},
    });
    if (!clearRes.ok) return clearRes;
    input.targets?.setExtra?.('forwardScreenSurface', outRes.value);
    return outRes;
  }

  const depthView = builder.view(input.depth, { aspect: 'depth-only' });
  const depthHasStencil = input.hasStencil === true || input.depth.format.includes('stencil');
  const reads = collectRouteAPassReads(depthView, input, aoTex);
  const packer = new ScreenToShadowPacker();
  const corners = new Float64Array(32);
  const state: RouteAPassState = {
    group0Bg: 0,
    group1Bg: 0,
    cascadeCount: 0,
    plan: undefined,
    hasDirectional: hasDir,
    drawFullscreen: full,
    gatherSpot: admission.gatherSpot === true,
    spotMode: admission.punctual?.spot,
  };

  const passRes = builder.addRasterPass(FORWARD_DIRECTIONAL_SHADOW_PASS, {
    reads,
    colorAttachments: [
      { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [1, 1, 1, 1] },
    ],
    depthAttachment: {
      target: input.depth,
      readOnly: true,
      ...(depthHasStencil ? { stencilReadOnly: true as const } : {}),
    },
    prepare(frame, res) {
      const prepared = input.prepareViewUniforms(frame, packer);
      state.cascadeCount = prepared.cascadeCount;
      state.plan = prepared.plan;
      state.hasDirectional = prepared.hasDirectional ?? hasDir;
      const defaultAo = admission.ambientOcclusion === true && aoTex !== undefined;
      state.drawFullscreen =
        (prepared.hasContact ?? admission.contact === true) || (prepared.hasAo ?? defaultAo);
      state.gatherSpot = prepared.gatherSpot ?? admission.gatherSpot === true;
      state.spotMode =
        prepared.spotMode !== undefined ? prepared.spotMode : admission.punctual?.spot;
      const bound = bindRouteAPassGroups(frame, res, input, prepared, packer, depthView, aoTex);
      state.group0Bg = bound.group0Bg;
      state.group1Bg = bound.group1Bg;
    },
    encode(pass, frame) {
      if (state.hasDirectional || state.drawFullscreen) {
        const minDepth = state.drawFullscreen ? 0 : packer.farDepth(state.cascadeCount);
        const dirSh = selectRouteADirectionalShader(
          shaders,
          admission.format,
          state.drawFullscreen,
        );
        pass.setScissor(0, 0, admission.width, admission.height);
        pass.setViewport(0, 0, admission.width, admission.height, minDepth, 1);
        pass.setShaderPipeline(dirSh);
        pass.setBindGroup(0, state.group0Bg as BindingSetId);
        pass.setBindGroup(1, state.group1Bg as BindingSetId);
        pass.draw(3);
      }
      encodeRouteAPunctualDraws(pass, frame, input, packer, corners, state);
    },
  });
  if (!passRes.ok) return passRes;
  input.targets?.setExtra?.('forwardScreenSurface', outRes.value);
  return outRes;
}
