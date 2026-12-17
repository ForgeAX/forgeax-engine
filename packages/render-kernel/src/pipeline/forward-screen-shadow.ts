import { PIPELINE_WGSL_ASSETS } from '@forgeax/engine-shader';
// Forward screen-space shadow projection: admission, punctual channel packing,
// clip-space proxy bounds, projection shaders, and screen-shadow receiver WGSL.

import { ALPHA_HASH_WGSL, GTAO_SLICE_INTEGRAL_WGSL } from '@forgeax/engine-shader';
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
import { KERNEL_SSAO_COS_SIN_TURNS_WGSL, KERNEL_WGSL_LOD_COVERAGE } from './shaders.js';
import {
  KERNEL_FULLSCREEN_TRIANGLE,
  KERNEL_LIGHT_FUNCTION_FALLBACK_WGSL,
  KERNEL_MATERIAL_CLIP_HELPER,
  KERNEL_SCENE_OBJECT,
  KERNEL_SKIN_INPUTS,
  KERNEL_SKIN_MATRIX,
  KERNEL_STANDARD_VIEW_UNIFORM,
  kernelPbrBindings,
  kernelPbrLighting,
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
const WGSL_CLIP_PLANES_GUARD = /* wgsl */ `  var _vc_any = false;
  var _vc_all = true;
  var _vc_cnt = 0u;
  if (dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0) {
    let _o = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0;
    _vc_any = _vc_any || _o;
    _vc_all = _vc_all && _o;
    _vc_cnt = _vc_cnt + 1u;
  }
  if (dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0) {
    let _o = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w < 0.0;
    _vc_any = _vc_any || _o;
    _vc_all = _vc_all && _o;
    _vc_cnt = _vc_cnt + 1u;
  }
  for (var _fsci: u32 = 0u; _fsci < 4u; _fsci = _fsci + 1u) {
    let _fscp = u_view.clip_planes_ext[_fsci];
    if (dot(_fscp.xyz, _fscp.xyz) > 0.0) {
      let _o = dot(in.world_pos, _fscp.xyz) + _fscp.w < 0.0;
      _vc_any = _vc_any || _o;
      _vc_all = _vc_all && _o;
      _vc_cnt = _vc_cnt + 1u;
    }
  }
  if (_vc_cnt > 0u && select(_vc_any, _vc_all, u_view.clip_meta.x > 0.5)) { discard; }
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

export const WGSL_FORWARD_DEPTH_POSITION_ONLY = PIPELINE_WGSL_ASSETS['forward_screen_shadow/001']
  .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_VIEW_UNIFORM))
  .replaceAll('__FX_TPL_1__', String(KERNEL_SCENE_OBJECT));

// ---------------------------------------------------------------------------
// WGSL: Alpha-Masked Depth Prepass (queue 2450 static / queue 2490 skinned)
// ---------------------------------------------------------------------------
function buildForwardDepthPrepassMaskedWgsl(skinned: boolean): string {
  const matExpr = skinned ? 'skin_mat' : 'obj.world';
  return PIPELINE_WGSL_ASSETS['forward_screen_shadow/002']
    .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_VIEW_UNIFORM))
    .replaceAll('__FX_TPL_1__', String(kernelPbrBindings(skinned)))
    .replaceAll('__FX_TPL_2__', String(kernelWgslTransformUv('u_mat', 'transform_mat_uv')))
    .replaceAll('__FX_TPL_3__', String(KERNEL_MATERIAL_CLIP_HELPER))
    .replaceAll('__FX_TPL_4__', String(ALPHA_HASH_WGSL))
    .replaceAll('__FX_TPL_5__', String(KERNEL_WGSL_LOD_COVERAGE))
    .replaceAll('__FX_TPL_6__', String(skinned ? KERNEL_SKIN_INPUTS : ''))
    .replaceAll('__FX_TPL_7__', String(skinned ? KERNEL_SKIN_MATRIX : ''))
    .replaceAll('__FX_TPL_8__', String(matExpr))
    .replaceAll('__FX_TPL_9__', String(WGSL_CLIP_PLANES_GUARD));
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

export const WGSL_FORWARD_SHADOW_PROJECTION = PIPELINE_WGSL_ASSETS['forward_screen_shadow/003']
  .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_VIEW_UNIFORM))
  .replaceAll('__FX_TPL_1__', String(KERNEL_FULLSCREEN_TRIANGLE))
  .replaceAll('__FX_TPL_2__', String(PROJ_PBR_SHADOW_ONLY_LIB))
  .replaceAll('__FX_TPL_3__', String(GTAO_SLICE_INTEGRAL_WGSL))
  .replaceAll('__FX_TPL_4__', String(KERNEL_SSAO_COS_SIN_TURNS_WGSL))
  .replaceAll('__FX_TPL_5__', String(WGSL_SPHERE_PROXY_TABLES));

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
export {
  buildForwardDepthPrepassCustomWgsl,
  buildForwardScreenShadowReceiverWgsl,
  type ForwardScreenShadowReceiverCustomOptions,
  WGSL_FORWARD_SCREEN_SHADOW_RECEIVER,
} from './forward-screen-shadow-receiver.js';

export interface ForwardDirectionalShadowRouteAWgslOptions {
  readonly point?: boolean | undefined;
  readonly spot?: boolean | undefined;
  readonly punctual?: boolean | undefined;
  readonly shadowParams?: boolean | undefined;
}

const ROUTE_A_FULLSCREEN_AND_DEPTH_WGSL = PIPELINE_WGSL_ASSETS['forward_screen_shadow/004'];

const ROUTE_A_STRUCTS_AND_INLINE_SSAO_WGSL = PIPELINE_WGSL_ASSETS['forward_screen_shadow/005'];

const ROUTE_A_DIRECTIONAL_AND_CONTACT_WGSL = PIPELINE_WGSL_ASSETS['forward_screen_shadow/006'];

const ROUTE_A_PUNCTUAL_COMMON_WGSL = PIPELINE_WGSL_ASSETS['forward_screen_shadow/007'].replaceAll(
  '__FX_TPL_0__',
  String(WGSL_SPHERE_PROXY_TABLES),
);

const ROUTE_A_POINT_FRAGMENTS_WGSL = PIPELINE_WGSL_ASSETS['forward_screen_shadow/008'];

function buildRouteASpotFragmentsWgsl(withShadowParams: boolean): string {
  const fullFilterExpr = withShadowParams
    ? 'shadowParams[8 + tile]'
    : 'spotDefaultShadowParams(light.metadata.x)';
  return PIPELINE_WGSL_ASSETS['forward_screen_shadow/009'].replaceAll(
    '__FX_TPL_0__',
    String(fullFilterExpr),
  );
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
