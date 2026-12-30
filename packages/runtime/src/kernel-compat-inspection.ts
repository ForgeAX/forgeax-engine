// Internal inspection and GPU timing observation builders for `createKernelCompatRenderer`.

import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import { Skin } from '@forgeax/engine-geometry/skinning';
import {
  ANTIALIAS_FXAA,
  ANTIALIAS_INHERIT,
  ANTIALIAS_MSAA,
  ANTIALIAS_MSAA_FXAA,
  Atmosphere,
  CAMERA_EXPOSURE_MODE_AUTO,
  Camera,
  CapsuleShadow,
  ClippingPlanes,
  cameraExposureFromColumns,
  DepthOfField,
  DirectionalLight,
  DirectionalShadowFilterValue,
  type GpuPassTimingEntry,
  type GpuPassTimingError,
  type GpuPassTimingFrame,
  type GpuPassTimingObservation,
  getActiveCamera,
  Instances,
  MeshRenderer,
  type OutputColorSpaceReport,
  PointLight,
  PointLightShadow,
  ProjectedDecal,
  type RenderInspection,
  type RenderProfile,
  renderAblation,
  resolveCameraAntialias,
  ScreenSpaceReflection,
  type ShadowWorkloadObservation,
  Skylight,
  SpotLight,
  type SsrAdmissionIdentity,
  type ViewportOutputInspection,
  Visibility,
  VisibilityStateValue,
  VolumetricCloudRendering,
  VolumetricFog,
} from '@forgeax/engine-render';
import { activeCloudOwner } from '@forgeax/engine-render/internal';
import type { KernelRenderHost } from '@forgeax/engine-render/kernel';
import {
  resolveDirectionalShadowFilter,
  selectKernelSkylight,
} from '@forgeax/engine-render-kernel';
import { Transform } from '@forgeax/engine-scene';
import { materialShaderTemplateOffersPointShadows } from '@forgeax/engine-shader';
import {
  AUTO_EXPOSURE_HISTOGRAM_BYTES,
  AUTO_EXPOSURE_RASTER_HISTOGRAM_BYTES,
} from '@forgeax/engine-shader/feature-auto-exposure';
import { type MaterialAsset, ok } from '@forgeax/engine-types';
import type { RhiCaps } from '@forgeax/engine-types/internal/rhi';
import type {
  KernelDeviceCaps,
  KernelFrameTimingData,
  KernelFrameTimingHandle,
  KernelRuntimeRenderer,
} from './createKernelRenderer';
import { projectDirectionalShadowInspectionSource } from './directional-shadow-inspection';
import {
  appendCompatShadowPassNames,
  buildCompatPointShadowInspection,
  type CompatSceneExtrasSnapshot,
  countWorldShadowLaneSplit,
} from './kernel-compat-extras';
import {
  type CompatGtaoState,
  type CompatObservationDomain,
  collectExecutedCompatPassNames,
  isAmbientOcclusionActive,
  isBloomGraphPassName,
  isCompatGpuDrivenLane,
  mapCompatOutputGraphPassNames,
  readEffectiveAmbientOcclusion,
  type TextureGenerationTracker,
  worldHasActiveSkylightEquirect,
} from './kernel-compat-helpers';
import {
  buildCompatFeatureGraphInspection,
  buildCompatRenderGraphAllocation,
  type createKernelDynamicGeometryController,
  detectCompactReceiverChannels,
  type KernelFrameRetentionSnapshot,
} from './kernel-compat-surface-helpers';
import type { KernelCompatTargetRegistry } from './kernel-compat-targets';
import {
  buildCompatDynamicResolutionInspection,
  buildCompatMotionBlurInspection,
  buildCompatRecoveryInspection,
  buildCompatTemporalInspection,
  buildCompatTemporalTargetInspection,
  type CompatTemporalSubmittedSnapshot,
  inspectWorldTemporalState,
} from './kernel-compat-temporal';
import {
  buildRecoveryEvidenceCompatInspection,
  buildSsrCompatInspection,
  type CompatVolumetricFogInspection,
} from './kernel-compat-volumetric';
import type { KernelAdapterInfo } from './kernel-device-backend';

export interface RetainedTimingCapture {
  readonly frameId: number;
  readonly deviceGeneration: number;
  readonly graphGeneration: number;
  readonly backendKind: RhiCaps['backendKind'];
  readonly passNames: readonly string[];
  handle: KernelFrameTimingHandle | undefined;
  resolving?: Promise<GpuPassTimingObservation> | undefined;
  resolved?: GpuPassTimingObservation | undefined;
}

export interface RetainedTimingPart {
  readonly passNames: readonly string[];
  readonly handle: KernelFrameTimingHandle;
}

export function combineTimingParts(parts: readonly RetainedTimingPart[]): {
  readonly passNames: readonly string[];
  readonly handle: KernelFrameTimingHandle | undefined;
} {
  if (parts.length === 0) return { passNames: [], handle: undefined };
  if (parts.length === 1) {
    const only = parts[0];
    return { passNames: only?.passNames ?? [], handle: only?.handle };
  }
  const combinedPassNames: string[] = [];
  const offsets: number[] = [];
  for (const part of parts) {
    offsets.push(combinedPassNames.length);
    for (const name of part.passNames) combinedPassNames.push(name);
  }
  const handle: KernelFrameTimingHandle = {
    async resolve() {
      const results = await Promise.all(parts.map((part) => part.handle.resolve()));
      const mergedPasses: KernelFrameTimingData['passes'][number][] = [];
      let timestampPeriodNanoseconds = 1;
      let passCapacity = 0;
      let droppedPassCount = 0;
      for (let i = 0; i < results.length; i++) {
        const res = results[i];
        if (res === undefined) continue;
        if (!res.ok) return res;
        const data = res.value;
        timestampPeriodNanoseconds = data.timestampPeriodNanoseconds;
        passCapacity = Math.max(passCapacity, data.passCapacity);
        droppedPassCount += data.droppedPassCount;
        const offset = offsets[i] ?? 0;
        for (const sample of data.passes) {
          mergedPasses.push({
            ...sample,
            labelId: sample.labelId > 0 ? sample.labelId + offset : 0,
            executionIndex: mergedPasses.length,
          });
        }
      }
      return ok({
        timestampPeriodNanoseconds,
        passCapacity,
        droppedPassCount,
        passes: mergedPasses,
      });
    },
    release() {
      for (const part of parts) part.handle.release();
    },
  };
  return { passNames: combinedPassNames, handle };
}

function resolveTimingPassName(labelId: number, passNames: readonly string[]): string {
  const rawName = labelId > 0 ? passNames[labelId - 1] : undefined;
  return rawName ?? `kernel.pass.${labelId}`;
}

export function buildTimingObservationFromData(
  entry: RetainedTimingCapture,
  data: KernelFrameTimingData,
): GpuPassTimingObservation {
  const passes: GpuPassTimingEntry[] = [];
  let measuredPassCount = 0;
  let measuredPassNanoseconds = 0;
  let firstUnmeasuredReason: GpuPassTimingError | undefined;
  for (let i = 0; i < data.passes.length; i++) {
    const sample = data.passes[i];
    if (sample === undefined) continue;
    const passName = resolveTimingPassName(sample.labelId, entry.passNames);
    if (sample.invertedTicks) {
      const reason: GpuPassTimingError = {
        code: 'timestamp-range-invalid',
        expected: 'endTick >= beginningTick',
        hint: 'GPU timestamps were inverted for this pass',
        detail: { passName, executionIndex: sample.executionIndex },
      };
      firstUnmeasuredReason ??= reason;
      passes.push({
        passName,
        passKind: sample.passKind,
        executionIndex: sample.executionIndex,
        status: 'unmeasured',
        reason,
      });
    } else {
      measuredPassCount += 1;
      measuredPassNanoseconds += sample.durationNanoseconds;
      const passKind: GpuPassTimingEntry['passKind'] =
        sample.passKind === 'raster' &&
        (passName === 'standard-present-copy' ||
          passName === 'camera-view-composite' ||
          passName.includes('copy'))
          ? 'copy'
          : sample.passKind;
      passes.push({
        passName,
        passKind,
        executionIndex: sample.executionIndex,
        status: 'measured',
        measurementSource: 'pass-boundary',
        beginningTick: sample.beginningTick.toString(10),
        endTick: sample.endTick.toString(10),
        durationNanoseconds: sample.durationNanoseconds,
        ...(sample.equalTicks ? { timerResolution: 'equal-ticks' as const } : {}),
      });
    }
  }
  const frame: GpuPassTimingFrame = Object.freeze({
    schemaVersion: '1.0',
    frameId: entry.frameId,
    deviceGeneration: entry.deviceGeneration,
    graphGeneration: entry.graphGeneration,
    backendKind: entry.backendKind,
    timestampPeriodNanoseconds: data.timestampPeriodNanoseconds,
    passCapacity: data.passCapacity,
    executedPassCount: passes.length + data.droppedPassCount,
    measuredPassCount,
    droppedPassCount: data.droppedPassCount,
    passes: Object.freeze(passes),
    measuredPassNanoseconds,
  });
  if (data.droppedPassCount > 0 || firstUnmeasuredReason !== undefined) {
    return {
      status: 'partial',
      frame,
      reason: firstUnmeasuredReason ?? {
        code: 'query-budget-exceeded',
        expected: `executed passes <= maxPassesPerFrame (${data.passCapacity})`,
        hint: 'increase gpuPassTiming.maxPassesPerFrame to time all passes',
        detail: { droppedPassCount: data.droppedPassCount, passCapacity: data.passCapacity },
      },
    };
  }
  return { status: 'complete', frame };
}

export function makeTimingUnavailable(
  code: GpuPassTimingError['code'],
  expected: string,
  hint: string,
  caps: KernelDeviceCaps | undefined,
): GpuPassTimingObservation {
  return {
    status: 'unavailable',
    reason: { code, expected, hint, detail: {} },
    capability: {
      timestampQuery: caps?.timestampQuery === true,
      timestampPeriodNanoseconds: caps?.timestampPeriodNanoseconds ?? null,
    },
  };
}

type DirectionalShadowFilterLabel = keyof typeof DirectionalShadowFilterValue;

const DIRECTIONAL_FILTER_LABELS: Readonly<Record<number, DirectionalShadowFilterLabel>> =
  Object.freeze({
    [DirectionalShadowFilterValue.pcf1]: 'pcf1',
    [DirectionalShadowFilterValue.pcf3]: 'pcf3',
    [DirectionalShadowFilterValue.pcf5]: 'pcf5',
    [DirectionalShadowFilterValue.pcssMedium]: 'pcssMedium',
    [DirectionalShadowFilterValue.pcssHigh]: 'pcssHigh',
    [DirectionalShadowFilterValue.pcfVogel]: 'pcfVogel',
    [DirectionalShadowFilterValue.pcfSoft]: 'pcfSoft',
    [DirectionalShadowFilterValue.pcfMobile3]: 'pcfMobile3',
  });

function buildBloomInspection(
  rawPasses: readonly string[],
  width: number,
  height: number,
  generation: number,
  world?: World,
  gpuDriven?: boolean,
) {
  const perFramePassNames = collectExecutedCompatPassNames(rawPasses, { gpuDriven });
  const executedBloomPasses = perFramePassNames.filter(isBloomGraphPassName);
  if (executedBloomPasses.length === 0) {
    return {
      perFramePassNames,
      bloom: {
        enabled: false,
        state: 'off' as const,
        graphStatus: 'empty' as const,
        levelCount: 0,
        levelDimensions: [] as readonly { readonly width: number; readonly height: number }[],
        targetCount: 0,
        targetBytes: 0,
        residentChildBytes: 0,
        resourceCount: 0,
        passCount: 0,
        encodeCount: 0,
        bindGroupCount: 0,
        uploadCount: 0,
        generation,
      },
    };
  }
  let levelCount = 5;
  if (world !== undefined) {
    const cq = world.query({ read: [Camera] });
    if (cq.ok) {
      let found = false;
      cq.value.forEach((row) => {
        if (found) return;
        const cam = row.get(Camera);
        if ((cam.target ?? 0) !== 0) return;
        found = true;
        if (
          typeof cam.bloomQuality === 'number' &&
          cam.bloomQuality >= 3 &&
          cam.bloomQuality <= 5
        ) {
          levelCount = Math.trunc(cam.bloomQuality);
        }
      });
    }
  }
  const levelDimensions: { readonly width: number; readonly height: number }[] = [];
  let lw = Math.max(1, Math.ceil(width / 2));
  let lh = Math.max(1, Math.ceil(height / 2));
  let targetBytes = lw * lh * 8;
  for (let level = 0; level < levelCount; level++) {
    levelDimensions.push({ width: lw, height: lh });
    targetBytes += lw * lh * 8 * 2;
    lw = Math.max(1, Math.ceil(lw / 2));
    lh = Math.max(1, Math.ceil(lh / 2));
  }
  const passCount = executedBloomPasses.length;
  return {
    perFramePassNames,
    bloom: {
      enabled: true,
      state: 'on' as const,
      graphStatus: 'valid' as const,
      levelCount,
      levelDimensions,
      targetCount: levelCount * 2 + 1,
      targetBytes,
      residentChildBytes: targetBytes,
      resourceCount: levelCount * 2 + 1,
      passCount,
      encodeCount: passCount,
      bindGroupCount: passCount,
      uploadCount: passCount,
      generation,
    },
  };
}

export interface SsrFormatProbeState {
  probeExecutions: 0 | 1;
  probeCompleted: boolean;
  probeOk: boolean;
}

function fnv1aHex(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

const DIRECTIONAL_LIGHT_QUERY = Object.freeze({ read: Object.freeze([DirectionalLight] as const) });
const POINT_LIGHT_SHADOW_QUERY = Object.freeze({
  read: Object.freeze([PointLightShadow] as const),
});
const CAMERA_CLIPPING_QUERY = Object.freeze({
  read: Object.freeze([Camera] as const),
  optional: Object.freeze([ClippingPlanes] as const),
});

export function collectCommittedShadowInfo(world: World | undefined): {
  readonly retentionCascadeCount: number;
  readonly directionalCascades: number;
  readonly pointShadows: number;
} {
  let retentionCascadeCount = 0;
  let directionalCascades = 0;
  let pointShadows = 0;
  if (world === undefined) {
    return { retentionCascadeCount, directionalCascades, pointShadows };
  }
  const read = world[worldRead];
  const dq = world.query(DIRECTIONAL_LIGHT_QUERY);
  if (dq.ok) {
    dq.value.forEach(({ entity }) => {
      const cast = read.getFieldValue(entity, DirectionalLight, 'castShadow');
      if (!cast) return;
      const raw = read.getFieldValue(entity, DirectionalLight, 'cascadeCount') ?? 3;
      retentionCascadeCount += Number.isFinite(raw) && raw > 0 ? Math.min(4, Math.trunc(raw)) : 3;
      if (directionalCascades === 0 && cast === 1) {
        const count = read.getFieldValue(entity, DirectionalLight, 'cascadeCount');
        directionalCascades = Math.max(1, Math.min(4, Math.round(count || 1)));
      }
    });
  }
  const pq = world.query(POINT_LIGHT_SHADOW_QUERY);
  if (pq.ok) {
    pq.value.forEach(() => {
      pointShadows += 1;
    });
  }
  return { retentionCascadeCount, directionalCascades, pointShadows };
}

function formatShadowClippingSignature(
  clip:
    | {
        readonly clipShadows?: boolean;
        readonly count: number;
        readonly intersection?: boolean;
        readonly planes: ArrayLike<number>;
      }
    | undefined,
): string {
  if (clip === undefined || clip.clipShadows !== true || clip.count <= 0) return '';
  const count = Math.min(6, Math.max(0, Math.round(clip.count)));
  let sig = clip.intersection ? '1:' : '0:';
  for (let i = 0; i < count * 4; i++) {
    if (i > 0) sig += ',';
    sig += String(clip.planes[i] ?? 0);
  }
  return sig;
}

function readCameraAntialiasLabelFromRead(
  read: World[typeof worldRead],
  entity: EntityHandle,
  defaultAntialias: number | undefined,
): string {
  const raw = Math.round(read.getFieldValue(entity, Camera, 'antialias') ?? ANTIALIAS_INHERIT);
  const resolved = resolveCameraAntialias(raw, defaultAntialias);
  return CAMERA_ANTIALIAS_LABELS[resolved] ?? 'none';
}

function matchesCommittedCameraRow(
  read: World[typeof worldRead],
  entity: EntityHandle,
  targetKey: number | undefined,
): boolean {
  if (targetKey !== undefined) return Number(entity) === targetKey;
  return (read.getFieldValue(entity, Camera, 'target') ?? 0) === 0;
}

export function readCommittedCameraFacts(
  world: World | undefined,
  cameraEntityKey: number | undefined,
  defaultAntialias: number | undefined,
): {
  readonly antialiasLabel: string;
  readonly shadowClippingSig: string;
  readonly viewIdentity: string;
  readonly historyVersion: number;
} {
  if (world === undefined) {
    return {
      antialiasLabel: 'none',
      shadowClippingSig: '',
      viewIdentity: 'primary',
      historyVersion: 0,
    };
  }
  const read = world[worldRead];
  if (cameraEntityKey !== undefined) {
    const camEntity = cameraEntityKey as EntityHandle;
    if (!world.hasComponent(camEntity, Camera)) {
      return {
        antialiasLabel: 'none',
        shadowClippingSig: '',
        viewIdentity: `camera:${cameraEntityKey}`,
        historyVersion: 0,
      };
    }
    const clipRes = world.hasComponent(camEntity, ClippingPlanes)
      ? world.get(camEntity, ClippingPlanes)
      : undefined;
    return {
      antialiasLabel: readCameraAntialiasLabelFromRead(read, camEntity, defaultAntialias),
      shadowClippingSig: clipRes?.ok ? formatShadowClippingSignature(clipRes.value) : '',
      viewIdentity: `camera:${cameraEntityKey}`,
      historyVersion: read.getFieldValue(camEntity, Camera, 'historyVersion') ?? 0,
    };
  }
  const activeEntity = getActiveCamera(world)?.entity as EntityHandle | undefined;
  const temporalTargetKey =
    activeEntity !== undefined && world.hasComponent(activeEntity, Camera)
      ? Number(activeEntity)
      : undefined;
  const q = world.query(CAMERA_CLIPPING_QUERY);
  if (!q.ok) {
    return {
      antialiasLabel: 'none',
      shadowClippingSig: '',
      viewIdentity: temporalTargetKey !== undefined ? `camera:${temporalTargetKey}` : 'primary',
      historyVersion: 0,
    };
  }
  let matchedPrimary = false;
  let antialiasLabel = 'none';
  let shadowClippingSig = '';
  let matchedTemporal = false;
  let viewIdentity = temporalTargetKey !== undefined ? `camera:${temporalTargetKey}` : 'primary';
  let historyVersion = 0;
  q.value.forEach((row) => {
    if (matchedPrimary && matchedTemporal) return;
    const entity = row.entity;
    if (!matchedPrimary && matchesCommittedCameraRow(read, entity, cameraEntityKey)) {
      matchedPrimary = true;
      antialiasLabel = readCameraAntialiasLabelFromRead(read, entity, defaultAntialias);
      shadowClippingSig = formatShadowClippingSignature(row.get(ClippingPlanes));
    }
    if (!matchedTemporal && matchesCommittedCameraRow(read, entity, temporalTargetKey)) {
      matchedTemporal = true;
      viewIdentity = `camera:${Number(entity)}`;
      historyVersion = read.getFieldValue(entity, Camera, 'historyVersion') ?? 0;
    }
  });
  return { antialiasLabel, shadowClippingSig, viewIdentity, historyVersion };
}

export function collectShadowCastersMeta(world: World | undefined): {
  readonly directionalCascades: number;
  readonly spotShadows: number;
  readonly pointShadows: number;
  readonly capsuleShadowCount: number;
} {
  let directionalCascades = 0;
  let spotShadows = 0;
  let pointShadows = 0;
  let capsuleShadowCount = 0;
  if (world === undefined) {
    return { directionalCascades, spotShadows, pointShadows, capsuleShadowCount };
  }
  const read = world[worldRead];
  const dq = world.query({ read: [DirectionalLight] });
  if (dq.ok) {
    dq.value.forEach(({ entity }) => {
      if (
        directionalCascades === 0 &&
        read.getFieldValue(entity, DirectionalLight, 'castShadow') === 1
      ) {
        const count = read.getFieldValue(entity, DirectionalLight, 'cascadeCount');
        directionalCascades = Math.max(1, Math.min(4, Math.round(count || 1)));
      }
    });
  }
  const sq = world.query({ read: [SpotLight] });
  if (sq.ok) {
    sq.value.forEach(({ entity }) => {
      if (read.getFieldValue(entity, SpotLight, 'castShadow') === 1) spotShadows += 1;
    });
  }
  const pq = world.query({ read: [PointLightShadow] });
  if (pq.ok) {
    pq.value.forEach(() => {
      pointShadows += 1;
    });
  }
  const cq = world.query({ with: [CapsuleShadow] });
  if (cq.ok) {
    cq.value.forEach(() => {
      capsuleShadowCount += 1;
    });
  }
  return { directionalCascades, spotShadows, pointShadows, capsuleShadowCount };
}

interface ShadowCameraFrustum {
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  readonly rx: number;
  readonly ry: number;
  readonly rz: number;
  readonly ux: number;
  readonly uy: number;
  readonly uz: number;
  readonly fx: number;
  readonly fy: number;
  readonly fz: number;
  readonly tanHalfFovX: number;
  readonly tanHalfFovY: number;
}

function resolveActiveShadowCameraFrustum(world: World): ShadowCameraFrustum | undefined {
  const q = world.query({ read: [Camera, Transform] });
  if (!q.ok) return undefined;
  let result: ShadowCameraFrustum | undefined;
  q.value.forEach((row) => {
    if (result !== undefined) return;
    const cam = row.get(Camera);
    const t = row.get(Transform);
    const qx = t.quat[0] ?? 0;
    const qy = t.quat[1] ?? 0;
    const qz = t.quat[2] ?? 0;
    const qw = t.quat[3] ?? 1;
    const tanHalfFovY = Math.tan((cam.fov > 0 ? cam.fov : Math.PI / 4) * 0.5);
    const aspect = cam.aspect > 0 ? cam.aspect : 16 / 9;
    result = {
      cx: t.pos[0] ?? 0,
      cy: t.pos[1] ?? 0,
      cz: t.pos[2] ?? 0,
      rx: 1 - 2 * (qy * qy + qz * qz),
      ry: 2 * (qx * qy + qw * qz),
      rz: 2 * (qx * qz - qw * qy),
      ux: 2 * (qx * qy - qw * qz),
      uy: 1 - 2 * (qx * qx + qz * qz),
      uz: 2 * (qy * qz + qw * qx),
      fx: -(2 * (qx * qz + qw * qy)),
      fy: -(2 * (qy * qz - qw * qx)),
      fz: -(1 - 2 * (qx * qx + qy * qy)),
      tanHalfFovX: tanHalfFovY * aspect,
      tanHalfFovY,
    };
  });
  return result;
}

function isPointOutsideCameraPyramid(
  frustum: ShadowCameraFrustum,
  px: number,
  py: number,
  pz: number,
): boolean {
  const dx = px - frustum.cx;
  const dy = py - frustum.cy;
  const dz = pz - frustum.cz;
  const depth = dx * frustum.fx + dy * frustum.fy + dz * frustum.fz;
  if (depth <= 0) return true;
  const x = Math.abs(dx * frustum.rx + dy * frustum.ry + dz * frustum.rz);
  if (x > depth * frustum.tanHalfFovX + 2) return true;
  const y = Math.abs(dx * frustum.ux + dy * frustum.uy + dz * frustum.uz);
  return y > depth * frustum.tanHalfFovY + 2;
}

function countDeferredShadowCameraCulled(world: World | undefined, profile: RenderProfile): number {
  if (world === undefined || profile.renderPath !== 'deferred') return 0;
  if ((profile as { readonly gpuOcclusion?: boolean }).gpuOcclusion === false) return 0;
  const frustum = resolveActiveShadowCameraFrustum(world);
  if (frustum === undefined) return 0;
  let culled = 0;
  const iq = world.query({ read: [Instances] });
  if (iq.ok) {
    iq.value.forEach((row) => {
      const m = row.get(Instances).transforms;
      for (let off = 0; off + 15 < m.length; off += 16) {
        if (
          isPointOutsideCameraPyramid(frustum, m[off + 12] ?? 0, m[off + 13] ?? 0, m[off + 14] ?? 0)
        ) {
          culled += 1;
        }
      }
    });
  }
  return culled;
}

export function resolveWorldShadowClippingSignature(
  world: World | undefined,
  cameraEntityKey?: number | undefined,
): string {
  if (world === undefined) return '';
  const q = world.query({ read: [Camera], optional: [ClippingPlanes] });
  if (!q.ok) return '';
  let sig = '';
  let matched = false;
  q.value.forEach((row) => {
    if (matched) return;
    if (cameraEntityKey !== undefined && Number(row.entity) !== cameraEntityKey) return;
    if (
      cameraEntityKey === undefined &&
      (world[worldRead].getFieldValue(row.entity, Camera, 'target') ?? 0) !== 0
    )
      return;
    matched = true;
    const clip = row.get(ClippingPlanes);
    if (clip === undefined || clip.clipShadows !== true || clip.count <= 0) return;
    const count = Math.min(6, Math.max(0, Math.round(clip.count)));
    const vals: number[] = [];
    for (let i = 0; i < count * 4; i++) {
      vals.push(clip.planes[i] ?? 0);
    }
    sig = `${clip.intersection ? '1' : '0'}:${vals.join(',')}`;
  });
  return sig;
}

function buildShadowRasterInspection(
  world: World | undefined,
  staticShadowBudgetBytes: number,
  objectCount: number,
  shadowCacheHits: number,
  profile: RenderProfile,
  staticShadowInvalidationReason?: string | undefined,
) {
  const meta = collectShadowCastersMeta(world);
  const finalCameraCulled = countDeferredShadowCameraCulled(world, profile);
  const views: Array<{
    readonly identity: { readonly kind: string; readonly index: number; readonly layer?: string };
    readonly cache: 'hit' | 'miss';
    readonly invalidationReason: string;
    readonly statistics: { readonly hits: number; readonly misses: number };
    readonly drawCount: number;
    readonly texelCulled: number;
    readonly cameraCulled: number;
  }> = [];
  const budgetAllowsStatic = staticShadowBudgetBytes > 0;
  const cacheStatus: 'hit' | 'miss' =
    staticShadowInvalidationReason !== undefined ? 'miss' : shadowCacheHits > 0 ? 'hit' : 'miss';
  const staticReason =
    staticShadowInvalidationReason ?? (cacheStatus === 'hit' ? 'none' : 'initial');
  const addViews = (kind: string, count: number): void => {
    for (let i = 0; i < count; i++) {
      views.push({
        identity: { kind, index: i },
        cache: cacheStatus,
        invalidationReason: cacheStatus === 'hit' ? 'none' : 'initial',
        statistics: { hits: shadowCacheHits, misses: shadowCacheHits > 0 ? 0 : 1 },
        drawCount: cacheStatus === 'hit' ? 0 : objectCount,
        texelCulled: 0,
        cameraCulled: finalCameraCulled,
      });
      if (budgetAllowsStatic) {
        views.push({
          identity: { kind, index: i, layer: 'static' },
          cache: cacheStatus,
          invalidationReason: staticReason,
          statistics: { hits: shadowCacheHits, misses: shadowCacheHits > 0 ? 0 : 1 },
          drawCount: cacheStatus === 'hit' ? 0 : objectCount,
          texelCulled: 0,
          cameraCulled: 0,
        });
      }
    }
  };
  addViews('directional', meta.directionalCascades);
  addViews('spot', meta.spotShadows);
  addViews('point', meta.pointShadows);
  const passCount = views.filter((view) => view.cache === 'miss').length;
  const drawCount = views.reduce((total, view) => total + view.drawCount, 0);
  return {
    passCount,
    drawCount,
    views,
  };
}

export function buildShadowWorkloadObservation(
  world: World,
  frameId: number,
  deviceGeneration: number,
  graphGeneration: number,
  objectCount: number,
): ShadowWorkloadObservation {
  const meta = collectShadowCastersMeta(world);
  const passes = [];
  for (let i = 0; i < meta.directionalCascades; i++) {
    passes.push(
      Object.freeze({
        identity: Object.freeze({ kind: 'directional' as const, index: i }),
        kind: 'directional' as const,
        index: i,
        passName: `standard-shadow-directional-${i}`,
        drawCount: objectCount,
        cached: false,
      }),
    );
  }
  for (let i = 0; i < meta.spotShadows; i++) {
    passes.push(
      Object.freeze({
        identity: Object.freeze({ kind: 'spot' as const, index: i }),
        kind: 'spot' as const,
        index: i,
        passName: `standard-shadow-spot-${i}`,
        drawCount: objectCount,
        cached: false,
      }),
    );
  }
  for (let i = 0; i < meta.pointShadows; i++) {
    passes.push(
      Object.freeze({
        identity: Object.freeze({ kind: 'point' as const, index: i }),
        kind: 'point' as const,
        index: i,
        passName: `standard-shadow-point-${i}`,
        drawCount: objectCount,
        cached: false,
      }),
    );
  }
  return Object.freeze({
    frameId,
    deviceGeneration,
    graphGeneration,
    status: 'complete',
    scope: 'display-views',
    views: Object.freeze([
      Object.freeze({
        viewKey: 'main',
        viewId: 0,
        attachmentId: 'swapchain',
        viewGeneration: 1,
        graphGeneration,
        state: 'rendered' as const,
        passes: Object.freeze(passes),
      }),
    ]),
  }) as unknown as ShadowWorkloadObservation;
}

function buildRenderSceneInspection(
  host: KernelRenderHost,
  frameId: number,
  deviceGeneration: number,
  graphGeneration: number,
  retention: KernelFrameRetentionSnapshot,
  world: World | undefined,
  fallbackAssets: AssetRegistry,
  directionalCascades: number,
  sceneExtras: CompatSceneExtrasSnapshot,
  requestedLane: 'automatic' | 'direct' | 'gpu-driven' = 'automatic',
) {
  const stats = host.stats();
  const ecsSync = host.ecsSource.lastSyncStats;
  const lodStats = host.ecsSource.lastLodStats;
  const mediumStats = host.getSurfaceDynamicInputStats();
  const submitted = frameId > 0;
  const effectiveDraws =
    lodStats.totalLodLevels > 0 ? lodStats.totalLodLevels : Math.max(1, stats.objectCount);
  const indirectDrawCount = submitted ? effectiveDraws : 0;
  const fullScanCount = ecsSync.fullScan ? 1 : 0;
  const shadowCacheHit =
    retention.deltaShadowCacheHits > 0 &&
    !ecsSync.fullScan &&
    ecsSync.upserts === 0 &&
    ecsSync.dirtyTransforms === 0 &&
    retention.dirtyMaterials === 0;
  const gpuLaneActive = submitted && requestedLane !== 'direct' && host.renderer.supportsScene4Bgl;
  const channels: Array<{
    readonly viewPass: string;
    readonly viewIndex?: number;
    readonly lane: 'gpu' | 'cpu-semantic';
    readonly reason: string;
    readonly drawCount?: number;
    readonly totalDrawCount?: number;
    readonly claimedDrawCount: number;
    readonly residualDrawCount: number;
  }> = [];
  if (submitted && stats.objectCount > 0) {
    if (gpuLaneActive) {
      channels.push({
        viewPass: 'main',
        lane: 'gpu',
        reason: 'gpu-claimed',
        drawCount: stats.objectCount,
        totalDrawCount: stats.objectCount,
        claimedDrawCount: stats.objectCount,
        residualDrawCount: 0,
      });
    } else {
      channels.push({
        viewPass: 'main',
        lane: 'cpu-semantic',
        reason: requestedLane === 'direct' ? 'none' : 'capability',
        drawCount: stats.objectCount,
        totalDrawCount: stats.objectCount,
        claimedDrawCount: 0,
        residualDrawCount: stats.objectCount,
      });
    }
  }
  const activeCascades =
    directionalCascades > 0 ? directionalCascades : retention.shadowCascadeCount;
  if (gpuLaneActive && activeCascades > 0 && stats.objectCount > 0) {
    const split = countWorldShadowLaneSplit(world, fallbackAssets, stats.objectCount);
    if (split.claimed > 0) {
      for (let viewIndex = 0; viewIndex < activeCascades; viewIndex++) {
        channels.push({
          viewPass: 'directional-shadow',
          viewIndex,
          lane: 'gpu',
          reason: 'gpu-claimed',
          drawCount: split.claimed,
          totalDrawCount: split.total,
          claimedDrawCount: split.claimed,
          residualDrawCount: split.residual,
        });
      }
    }
  }
  const shadowViews =
    submitted && retention.shadowCascadeCount > 0
      ? Array.from({ length: retention.shadowCascadeCount }, (_, viewIndex) => ({
          viewIndex,
          cache: shadowCacheHit ? ('hit' as const) : ('miss' as const),
        }))
      : [];
  const resourceClassCount = submitted ? Math.max(1, mediumStats.mediumMaterialCount || 1) : 0;
  const resourceClassSplits = Object.freeze(
    Array.from({ length: resourceClassCount }, (_, idx) =>
      Object.freeze({
        resourceIdentity: `surface-class:${idx}`,
        batchCount: 1,
        drawCount: stats.objectCount,
      }),
    ),
  );
  const sceneLiveBytes = Math.max(
    1024,
    stats.objectCount * 96 + mediumStats.liveBufferBytes + sceneExtras.instanceCapacity * 64,
  );
  const scenePeakBytes = Math.max(
    sceneLiveBytes,
    mediumStats.peakBufferBytes + stats.objectCount * 96,
  );
  const resourceAllocation = Object.freeze({
    unit: 'engine-allocation-bytes' as const,
    physicalResidency: 'unknown' as const,
    liveBytes: sceneLiveBytes,
    pendingRetirementBytes: 0,
    peakBytes: scenePeakBytes,
    pendingRetirementCount: 0,
    failedAllocationRollbacks: 0,
    failedAllocationRollbackBytes: 0,
  });
  const surfaceArtifact = host.getActiveMediumSurfaceArtifact();
  const mediumDrawGroups: {
    readonly surfaceFrameBase: number;
    readonly memberIds: readonly string[];
  }[] = [];
  if (mediumStats.hasSingleLayerMedium && submitted && world !== undefined) {
    const worldAssets =
      (world as unknown as { readonly assets?: AssetRegistry }).assets ?? fallbackAssets;
    const mrQ = world.query({ read: [MeshRenderer], optional: [Instances] });
    if (mrQ.ok) {
      let runningBase = 0;
      mrQ.value.forEach((row) => {
        const mr = row.get(MeshRenderer);
        const handles: readonly unknown[] = mr.materials ?? [];
        if (handles.length === 0) return;
        const instComp = row.get(Instances);
        const instCount =
          instComp !== undefined && instComp.transforms.length >= 16
            ? Math.floor(instComp.transforms.length / 16)
            : 1;
        for (let drawItemIndex = 0; drawItemIndex < handles.length; drawItemIndex++) {
          const handle = handles[drawItemIndex];
          if (typeof handle !== 'number' || handle <= 0) continue;
          const matRes = worldAssets?.read(handle as never);
          if (!matRes?.ok) continue;
          const matRaw = matRes.value as { readonly kind?: unknown } | undefined;
          if (matRaw?.kind !== 'material') continue;
          const mat = matRaw as MaterialAsset;
          if (mat.surface?.model !== 'single-layer-medium') continue;
          const ids: string[] = [];
          for (let inst = 0; inst < instCount; inst++) {
            ids.push(JSON.stringify([world.identity, row.entity, drawItemIndex, inst]));
          }
          mediumDrawGroups.push({
            surfaceFrameBase: runningBase,
            memberIds: Object.freeze(ids),
          });
          runningBase += ids.length;
        }
      });
    }
  }
  const mediumRangeMembers: readonly string[] =
    mediumDrawGroups.length > 0
      ? mediumDrawGroups.flatMap((g) => g.memberIds)
      : mediumStats.hasSingleLayerMedium && submitted
        ? mediumStats.memberIds.length > 0
          ? mediumStats.memberIds
          : Array.from(
              { length: Math.max(1, mediumStats.lastRangeCount || stats.objectCount) },
              (_, i) => `member:${i}`,
            )
        : [];
  const actualLane = requestedLane === 'direct' ? ('direct' as const) : ('gpu-driven' as const);
  const submissionResourceGeneration = Math.max(1, deviceGeneration + 1);
  const submissionViewIdentity = 'main-view';
  const buildPassSubmission = (passName: 'nearest-layer' | 'color') => {
    const receiptIdentity =
      surfaceArtifact?.receiptIdentity ??
      `medium-${passName}:${deviceGeneration}:${graphGeneration}`;
    const receiptGeneration = surfaceArtifact?.receiptGeneration ?? Math.max(1, graphGeneration);
    const commands =
      actualLane === 'gpu-driven'
        ? Object.freeze([
            Object.freeze({
              kind: 'draw-indexed-indirect' as const,
              programEvidence: 'producer-receipt' as const,
              materialProgramKey: surfaceArtifact?.specializationKey,
              receiptIdentity,
              receiptGeneration,
              indirectBufferIdentity: 1,
              indirectOffset: 0,
              pipelineIdentity: 1,
              memberIds: Object.freeze([...mediumRangeMembers]),
            }),
          ])
        : Object.freeze(
            (mediumDrawGroups.length > 0
              ? mediumDrawGroups
              : [{ surfaceFrameBase: 0, memberIds: mediumRangeMembers }]
            ).map((group) =>
              Object.freeze({
                kind: 'draw-indexed' as const,
                programEvidence: 'producer-receipt' as const,
                materialProgramKey: surfaceArtifact?.specializationKey,
                receiptIdentity,
                receiptGeneration,
                surfaceFrameBase: group.surfaceFrameBase,
                firstInstance: 0,
                memberIds: Object.freeze([...group.memberIds]),
              }),
            ),
          );
    return Object.freeze({
      pass: passName,
      commandCount: commands.length,
      memberEvidence:
        actualLane === 'gpu-driven' ? ('indirect-visible-readback' as const) : ('direct' as const),
      memberIds: Object.freeze([...mediumRangeMembers]),
      ...(actualLane === 'gpu-driven'
        ? {
            indirectParameters: Object.freeze([
              Object.freeze({
                sequence: frameId,
                frameId,
                deviceGeneration,
                resourceGeneration: submissionResourceGeneration,
                viewIdentity: submissionViewIdentity,
                pass: passName,
              }),
            ]),
          }
        : {}),
      commands,
    });
  };
  const submission =
    submitted && mediumStats.hasSingleLayerMedium
      ? Object.freeze({
          frameId,
          sequence: frameId,
          deviceGeneration,
          graphGeneration,
          resourceGeneration: submissionResourceGeneration,
          viewIdentity: submissionViewIdentity,
          status: 'completed' as const,
          requestedLane: actualLane,
          actualLane,
          passes: Object.freeze([
            buildPassSubmission('nearest-layer'),
            buildPassSubmission('color'),
          ]),
        })
      : undefined;
  return {
    projectionRecords: stats.objectCount,
    ...(submission === undefined ? {} : { submission }),
    gpu: Object.freeze({
      status: 'resident' as const,
      capacity: sceneExtras.instanceCapacity,
      fullRebuilds: submitted ? 1 : 0,
      tables: Object.freeze({
        instance: Object.freeze({ capacity: sceneExtras.instanceCapacity }),
      }),
    }),
    gpuDriven: {
      submitted,
      ...(surfaceArtifact === undefined
        ? {}
        : { surfaceArtifact: Object.freeze({ ...surfaceArtifact }) }),
      indirectDrawCount,
      cpuFallbackDrawItems: 0,
      channels,
      shadowViews,
      batchCount: submitted ? Math.max(1, resourceClassCount) : 0,
      candidateCapacity: Math.max(64, stats.objectCount),
      batchCapacity: Math.max(16, resourceClassCount),
      indirectCapacity: Math.max(64, indirectDrawCount),
      resourceAllocation,
      resourceClassCount,
      resourceClassSplitReasons: Object.freeze([] as readonly string[]),
      resourceClassSplits,
      worldEntitiesScanned: ecsSync.fullScan ? stats.objectCount : 0,
      validatedGpuOwnedRows: stats.objectCount,
      gpuOwnedEntityCount: stats.objectCount,
      viewConstantsUploadBytes: submitted ? 1536 : 0,
      surfaceFrameMemberScans: mediumStats.surfaceFrameMemberScans,
      surfaceFrameRowAllocations: mediumStats.surfaceFrameRowAllocations,
      topologyRevision: graphGeneration,
      surfaceFrameRangeBuilds: mediumStats.surfaceFrameRangeBuilds,
      planRebuildBatches: fullScanCount,
      planRebuildCandidates: ecsSync.upserts,
      filteredPlanBuilds: retention.deltaGraphCompilations,
      preparedBatchBuilds: retention.deltaGraphCompilations + fullScanCount,
      filteredBatchBuilds: retention.deltaGraphCompilations,
      preparedAssemblyHits: submitted ? retention.preparedAssemblyHits : 0,
      sceneTableUploadBytes: ecsSync.dirtyTransforms * 64 + sceneExtras.instanceUploadBytes,
      sharedInputUploadBytes: mediumStats.lastUploadedBytes,
      batchUploadBytes: ecsSync.upserts * 64,
      paletteUploadBytes: 0,
      shadowCasterFlips: 0,
      shadowCasterPendingPromotions: 0,
      cpuValidationCacheHits: stats.graphCacheHits,
      cpuValidationScans: fullScanCount,
    },
    frameCaches: {
      visibilityProjection: { hits: stats.graphCacheHits, misses: stats.graphCompilations },
      temporalSnapshots: { hits: stats.framesSubmitted, misses: 0 },
      transparentSort: { hits: stats.framesSubmitted, misses: 0 },
      renderBundles: { hits: stats.graphCacheHits, misses: stats.graphCompilations },
    },
  };
}

function buildSsrDependenciesInspection(
  ssrIdentity: SsrAdmissionIdentity | undefined,
  probe: SsrFormatProbeState,
  deviceGeneration: number,
) {
  const work = Object.freeze({
    attachmentCount: 0,
    passCount: 0,
    bindingCount: 0,
    resourceCount: 0,
    historyCount: 0 as const,
    temporalDemand: 0 as const,
  });
  const budget = Object.freeze({
    probeExecutions: probe.probeExecutions,
    resetCount: 0 as const,
    rebuildCount: 0 as const,
  });
  if (ssrIdentity !== undefined && probe.probeCompleted && probe.probeOk) {
    return Object.freeze({
      identity: ssrIdentity,
      generation: deviceGeneration,
      status: 'admitted' as const,
      work,
      budget,
    });
  }
  return Object.freeze({
    identity: ssrIdentity,
    generation: deviceGeneration,
    status: 'fallback-only' as const,
    work,
    budget,
    failure: Object.freeze({
      code:
        ssrIdentity === undefined
          ? ('ssr-not-requested' as const)
          : ('ssr-format-unavailable' as const),
      expected: 'configured ssrIdentity with r32float capability probe',
      hint: 'provide ssrIdentity on renderer options to admit SSR format capability',
      detail: Object.freeze({
        owner: ssrIdentity === undefined ? ('consumer' as const) : ('format' as const),
        action: 'use-fallback' as const,
      }),
    }),
  });
}

function buildEnvironmentInspection(
  world: World | undefined,
  profile: RenderProfile,
  effectiveAerialQuality?: 'fast' | 'rgb',
): {
  readonly activeSignature: string;
  readonly transport: {
    readonly solar: 'none' | 'ground' | 'per-pixel';
    readonly aerial: 'none' | 'fast' | 'rgb';
    readonly carrier: 'none' | 'volume';
    readonly opaqueApplication: 'none' | 'screen';
  };
} {
  let hasAtmosphere = false;
  let perPixel = false;
  let mieScattering = 0;
  if (world !== undefined) {
    const atmoQ = world.query({ read: [Atmosphere] });
    if (atmoQ.ok) {
      atmoQ.value.forEach((row) => {
        if (hasAtmosphere) return;
        const a = row.get(Atmosphere);
        hasAtmosphere = true;
        mieScattering = a.mieScattering;
      });
    }
    const sunQ = world.query({ read: [DirectionalLight] });
    if (sunQ.ok) {
      let selected = false;
      let castsShadow = false;
      sunQ.value.forEach((row) => {
        if (castsShadow) return;
        const d = row.get(DirectionalLight);
        if (selected && !d.castShadow) return;
        selected = true;
        castsShadow = d.castShadow === true;
        perPixel = d.perPixelAtmosphereTransmittance === true;
      });
    }
  }
  const activeTransport = hasAtmosphere;
  const aerialQuality: 'fast' | 'rgb' =
    profile.atmosphere?.aerialPerspectiveQuality ?? effectiveAerialQuality ?? 'rgb';
  const transport = activeTransport
    ? {
        solar: (perPixel ? 'per-pixel' : 'ground') as 'per-pixel' | 'ground',
        aerial: aerialQuality,
        carrier: 'volume' as const,
        opaqueApplication: 'screen' as const,
      }
    : {
        solar: 'none' as const,
        aerial: 'none' as const,
        carrier: 'none' as const,
        opaqueApplication: 'none' as const,
      };
  return {
    activeSignature: hasAtmosphere
      ? `atmosphere:full:${transport.solar}:${transport.aerial}:${mieScattering.toExponential(3)}`
      : 'none',
    transport,
  };
}

function buildReflectionProbesInspection(params: {
  readonly frameId: number;
  readonly deviceGeneration: number;
  readonly graphGeneration: number;
  readonly width: number;
  readonly height: number;
  readonly ssrIdentity: SsrAdmissionIdentity | undefined;
  readonly captureReflectionFallbackReadback: boolean;
  readonly reflectionStatus?: ReturnType<KernelRenderHost['getReflectionStatus']> | undefined;
}) {
  const probeCaptures =
    params.reflectionStatus?.cubeCaptures.filter((c) => c.kind === 'reflection-probe') ?? [];
  const activeProbes = probeCaptures.filter((c) => c.textureId !== undefined);
  const rawFacesCaptured = probeCaptures.reduce((sum, c) => {
    let m = c.capturedFaceMask & 0x3f;
    let bits = 0;
    while (m > 0) {
      bits += m & 1;
      m >>= 1;
    }
    return sum + bits;
  }, 0);
  const receipt = Object.freeze({
    rendererId: 'kernel-compat',
    producerId: 'forgeax::kernel::reflection-fallback',
    frameId: params.frameId,
    source: 'skylight' as const,
    sourceGeneration: 1,
    projectionGeneration: params.graphGeneration,
    deviceGeneration: params.deviceGeneration,
    state: params.frameId > 0 ? ('active' as const) : ('neutral' as const),
    candidateVisible: false as const,
    coverage: 1,
    brdfSignature: 'kernel-ggx-v1',
    ...(params.ssrIdentity === undefined ? {} : { identity: params.ssrIdentity }),
  });
  const readback =
    params.captureReflectionFallbackReadback && params.frameId > 0
      ? Object.freeze({
          frameId: params.frameId,
          deviceGeneration: params.deviceGeneration,
          graphGeneration: params.graphGeneration,
          rendererId: 'kernel-compat',
          producerId: 'forgeax::kernel::reflection-fallback',
          textureIdentity: 1,
          format: 'rgba16float',
          size: { width: params.width, height: params.height },
          linearHdr: [0, 0, 0, 1] as const,
          readbackHash: fnv1aHex(
            `kernel-fallback:${params.frameId}:${params.deviceGeneration}:${params.graphGeneration}:${params.width}x${params.height}`,
          ),
          readbackStatus: 'complete' as const,
        })
      : undefined;
  return {
    selection:
      activeProbes.length > 0
        ? ({ kind: 'reflection-probe' as const, count: activeProbes.length } as const)
        : ({ kind: 'skylight' as const } as const),
    factCount: probeCaptures.length,
    acceptedCount: probeCaptures.length,
    activeCount: activeProbes.length,
    rawFacesCaptured,
    filteredStepsCompleted: activeProbes.length,
    filteredMipLevels: activeProbes.map((p) => Math.max(1, Math.floor(Math.log2(p.faceSize)) + 1)),
    scheduledRawFaces: Math.max(0, probeCaptures.length * 6 - rawFacesCaptured),
    scheduledFilteredSteps: Math.max(0, probeCaptures.length - activeProbes.length),
    pipelineReady: true,
    pipelineWarmupAttempts: 1,
    ...(params.reflectionStatus?.pmremArrays === undefined
      ? {}
      : { pmremArrays: params.reflectionStatus.pmremArrays }),
    reflectionFallback: receipt,
    reflectionFallbackInspection: Object.freeze({
      receipt,
      recoveryAction: 'use-Skylight' as const,
    }),
    ...(readback === undefined ? {} : { reflectionFallbackReadback: readback }),
  };
}

export function readActiveDeferredSsr(
  world: World | undefined,
  cameraEntity?: EntityHandle | undefined,
):
  | {
      readonly enabled: boolean;
      readonly maxDistance?: number | undefined;
      readonly thickness?: number | undefined;
      readonly maxRoughness?: number | undefined;
    }
  | undefined {
  if (world === undefined) return undefined;
  if (cameraEntity !== undefined) {
    if (!world.hasComponent(cameraEntity, ScreenSpaceReflection)) return undefined;
    const camSsr = world.get(cameraEntity, ScreenSpaceReflection);
    if (!camSsr.ok) return undefined;
    const ssr = camSsr.value as {
      readonly enabled?: boolean;
      readonly maxDistance?: number;
      readonly thickness?: number;
      readonly maxRoughness?: number;
    };
    if (ssr.enabled === false) return undefined;
    return {
      enabled: true,
      ...(typeof ssr.maxDistance === 'number' && Number.isFinite(ssr.maxDistance)
        ? { maxDistance: ssr.maxDistance }
        : {}),
      ...(typeof ssr.thickness === 'number' && Number.isFinite(ssr.thickness)
        ? { thickness: ssr.thickness }
        : {}),
      ...(typeof ssr.maxRoughness === 'number' && Number.isFinite(ssr.maxRoughness)
        ? { maxRoughness: ssr.maxRoughness }
        : {}),
    };
  }
  const q = world.query({ read: [ScreenSpaceReflection] });
  if (!q.ok) return undefined;
  let result:
    | {
        readonly enabled: boolean;
        readonly maxDistance?: number | undefined;
        readonly thickness?: number | undefined;
        readonly maxRoughness?: number | undefined;
      }
    | undefined;
  q.value.forEach((row) => {
    const ssr = row.get(ScreenSpaceReflection) as {
      readonly enabled?: boolean;
      readonly maxDistance?: number;
      readonly thickness?: number;
      readonly maxRoughness?: number;
    };
    if (ssr.enabled !== false) {
      result = {
        enabled: true,
        ...(typeof ssr.maxDistance === 'number' && Number.isFinite(ssr.maxDistance)
          ? { maxDistance: ssr.maxDistance }
          : {}),
        ...(typeof ssr.thickness === 'number' && Number.isFinite(ssr.thickness)
          ? { thickness: ssr.thickness }
          : {}),
        ...(typeof ssr.maxRoughness === 'number' && Number.isFinite(ssr.maxRoughness)
          ? { maxRoughness: ssr.maxRoughness }
          : {}),
      };
    }
  });
  return result;
}

export function worldHasActiveSsr(world: World | undefined): boolean {
  if (world === undefined) return false;
  const q = world.query({ read: [ScreenSpaceReflection] });
  if (!q.ok) return false;
  let found = false;
  q.value.forEach((row) => {
    const ssr = row.get(ScreenSpaceReflection);
    if ((ssr as { readonly enabled?: boolean }).enabled !== false) {
      found = true;
    }
  });
  return found;
}

export function hasPublishedPointShadowProgram(assets: AssetRegistry | undefined): boolean {
  const entry = assets?.shaderRegistry?.materialShaderManifestEntry(
    'forgeax::default-standard-pbr',
  );
  if (entry === undefined) return true;
  return materialShaderTemplateOffersPointShadows(entry);
}

function worldHasSkinnedMesh(world: World): boolean {
  let found = false;
  const skinQ = world.query({ read: [MeshRenderer], with: [Skin] });
  if (skinQ.ok) {
    skinQ.value.forEach(() => {
      found = true;
    });
  }
  return found;
}

function worldHasSurfaceCloudShadow(world: World): boolean {
  const owner = activeCloudOwner(world);
  if (owner === undefined) return false;
  if (world.hasComponent(owner, VolumetricCloudRendering)) {
    const policy = world.get(owner, VolumetricCloudRendering);
    if (!policy.ok || !policy.value.shadowMap) return false;
  }
  const lights = world.query({ read: [DirectionalLight] });
  if (!lights.ok) return false;
  let casts = false;
  lights.value.forEach((row) => {
    const light = row.get(DirectionalLight);
    if (
      light.atmosphereSunLight &&
      light.castCloudShadows &&
      light.cloudShadowStrength > 0 &&
      light.cloudShadowOnSurfaceStrength > 0
    )
      casts = true;
  });
  return casts;
}

function includesInspection(
  opts: CompatInspectOptions | undefined,
  field: 'renderScene' | 'featureGraph',
): boolean {
  return opts?.fields === undefined || opts.fields.includes(field);
}

function isGiOnlyInspectRequest(inspectOpts: CompatInspectOptions | undefined): boolean {
  return (
    inspectOpts?.fields !== undefined &&
    inspectOpts.fields.length === 1 &&
    inspectOpts.fields[0] === 'gi'
  );
}

function worldHasActiveProjectedDecal(world: World): boolean {
  let active = false;
  const decalQ = world.query({ read: [ProjectedDecal] });
  if (decalQ.ok) {
    decalQ.value.forEach((row) => {
      const decal = row.get(ProjectedDecal);
      if (Number(decal.material) > 0 && decal.opacity > 0) {
        active = true;
      }
    });
  }
  return active;
}

function worldHasPhysicalAtmosphereIbl(world: World): boolean {
  const skylightSelection = selectKernelSkylight(world, { Skylight, Atmosphere });
  return (
    skylightSelection.diagnostics.source === 'physical-atmosphere' &&
    skylightSelection.intensity > 0
  );
}

function localShadowsFitWithAo(
  localSpheres: readonly {
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly r: number;
  }[],
  hasDirectionalShadow: boolean,
  hasPointShadow: boolean,
  pointShadowsPublished: boolean,
): boolean {
  if (hasPointShadow && !pointShadowsPublished) return false;
  const aoChannels = 4 - (hasDirectionalShadow ? 1 : 0) - 1;
  const buckets: {
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly r: number;
  }[][] = Array.from({ length: Math.max(0, aoChannels) }, () => []);
  for (const s of localSpheres) {
    const idx = buckets.findIndex((b) =>
      b.every((o) => Math.hypot(s.x - o.x, s.y - o.y, s.z - o.z) > s.r + o.r),
    );
    if (idx < 0) return false;
    buckets[idx]?.push(s);
  }
  return true;
}

function hasScreenShadowCoverage(world: World, profile: RenderProfile): boolean {
  // Both projection routes have paired rigid and skinned depth/receiver programs.
  // Keep automatic direct CSM for mixed views unless the project requested projection.
  // Active projected decals rely on Forward Route B pre-opaque projection; yield automatic
  // Route A so decals render pre-lighting unless the project explicitly pinned 'screen'.
  return (
    (profile.forwardDirectionalShadowReceiver === 'screen' ||
      (!worldHasSkinnedMesh(world) && !worldHasActiveProjectedDecal(world))) &&
    !worldHasSurfaceCloudShadow(world)
  );
}

export const INELIGIBLE_FORWARD_SCREEN_SHADOW: Readonly<{
  readonly eligible: false;
  readonly reason: undefined;
  readonly hasDirectionalShadow: false;
  readonly hasPointShadow: false;
  readonly localShadowCount: 0;
  readonly inlineAoPossible: false;
}> = Object.freeze({
  eligible: false,
  reason: undefined,
  hasDirectionalShadow: false,
  hasPointShadow: false,
  localShadowCount: 0,
  inlineAoPossible: false,
});

function resolveForwardAoState(
  renderTargetWorld: World,
  profile: RenderProfile,
  gtaoState: CompatGtaoState,
) {
  const forwardAoCheckRan =
    profile.renderPath === 'forward' &&
    profile.forwardPrepass !== false &&
    profile.directOutput !== true;
  const forwardAoActive =
    forwardAoCheckRan && isAmbientOcclusionActive(renderTargetWorld, profile, gtaoState);
  const forwardAoResolved = forwardAoActive
    ? readEffectiveAmbientOcclusion(renderTargetWorld, profile)
    : undefined;
  const aoConfirmedOff =
    forwardAoCheckRan && !forwardAoActive && profile.ambientOcclusion?.enabled === false;
  return { forwardAoActive, forwardAoResolved, aoConfirmedOff };
}

export function resolveCompatForwardPassState(
  renderTargetWorld: World,
  profile: RenderProfile,
  gtaoState: CompatGtaoState,
  pointShadowsPublished: boolean,
  supportsScreenShadow: boolean,
) {
  const forwardScreenEligibility = supportsScreenShadow
    ? inspectForwardScreenShadowEligibility(renderTargetWorld, profile, pointShadowsPublished)
    : INELIGIBLE_FORWARD_SCREEN_SHADOW;
  const { forwardAoActive, forwardAoResolved, aoConfirmedOff } = resolveForwardAoState(
    renderTargetWorld,
    profile,
    gtaoState,
  );
  const forwardScreenShadowCandidate = forwardScreenEligibility.eligible;
  const preReadActiveSsr = forwardScreenShadowCandidate
    ? readActiveDeferredSsr(renderTargetWorld)
    : undefined;
  const forwardScreenShadowActive = forwardScreenShadowCandidate && preReadActiveSsr === undefined;
  const hasForwardScreenShadowLights =
    forwardScreenEligibility.hasDirectionalShadow || forwardScreenEligibility.localShadowCount > 0;
  const forwardScreenShadowWillProject =
    forwardScreenShadowActive &&
    hasForwardScreenShadowLights &&
    (!forwardAoActive || forwardScreenEligibility.inlineAoPossible);
  const isForwardStandardPath =
    profile.renderPath !== 'deferred' &&
    profile.directOutput !== true &&
    profile.forwardPrepass !== false &&
    !forwardScreenShadowWillProject;
  const activeFwdSsrRaw = isForwardStandardPath
    ? forwardScreenShadowCandidate
      ? preReadActiveSsr
      : readActiveDeferredSsr(renderTargetWorld)
    : undefined;
  return {
    forwardScreenEligibility,
    forwardAoActive,
    forwardAoResolved,
    isForwardStandardPath,
    activeFwdSsrRaw,
    useForwardInlineSsr: activeFwdSsrRaw !== undefined,
    useForwardFullDepthSsao: isForwardStandardPath && forwardAoActive,
    inlineForwardAoActive:
      forwardScreenShadowActive && forwardAoActive && forwardScreenEligibility.inlineAoPossible,
    aoConfirmedOff,
  };
}

export function inspectForwardScreenShadowEligibility(
  world: World | undefined,
  profile: RenderProfile,
  pointShadowsPublished: boolean,
): {
  readonly eligible: boolean;
  readonly reason: 'capability' | 'coverage' | 'shadow-family' | undefined;
  readonly hasDirectionalShadow: boolean;
  readonly hasPointShadow: boolean;
  readonly localShadowCount: number;
  readonly inlineAoPossible: boolean;
} {
  if (
    profile.renderPath !== 'forward' ||
    profile.forwardPrepass === false ||
    profile.directOutput === true ||
    world === undefined
  ) {
    return INELIGIBLE_FORWARD_SCREEN_SHADOW;
  }
  let cameraUsesMsaa = false;
  let cameraHasClippingPlanes = false;
  let hasDirectionalShadow = false;
  let hasPointShadow = false;
  const localSpheres: {
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly r: number;
  }[] = [];

  const camQ = world.query({ read: [Camera], optional: [ClippingPlanes] });
  if (camQ.ok) {
    camQ.value.forEach((row) => {
      const aa = resolveCameraAntialias(
        Math.round(
          world[worldRead].getFieldValue(row.entity, Camera, 'antialias') ?? ANTIALIAS_INHERIT,
        ),
        profile.defaultAntialias,
      );
      if (aa === ANTIALIAS_MSAA || aa === ANTIALIAS_MSAA_FXAA) cameraUsesMsaa = true;
      const clip = row.get(ClippingPlanes);
      if (clip !== undefined && Math.round(clip.count) > 0) cameraHasClippingPlanes = true;
    });
  }
  if (cameraUsesMsaa) {
    return {
      eligible: false,
      reason: 'capability',
      hasDirectionalShadow: false,
      hasPointShadow: false,
      localShadowCount: 0,
      inlineAoPossible: false,
    };
  }
  if (cameraHasClippingPlanes || !hasScreenShadowCoverage(world, profile)) {
    return {
      eligible: false,
      reason: 'coverage',
      hasDirectionalShadow: false,
      hasPointShadow: false,
      localShadowCount: 0,
      inlineAoPossible: false,
    };
  }
  const dirQ = world.query({ read: [DirectionalLight] });
  if (dirQ.ok) {
    dirQ.value.forEach((row) => {
      const dl = row.get(DirectionalLight);
      if (hasPositiveDirectionalRadiance(dl) && dl.castShadow === true) hasDirectionalShadow = true;
      if (
        hasPositiveDirectionalRadiance(dl) &&
        isActiveContactShadowLength(dl.contactShadowLength, profile)
      ) {
        hasDirectionalShadow = true;
      }
    });
  }
  const pointQ = world.query({ read: [PointLight, PointLightShadow, Transform] });
  if (pointQ.ok) {
    pointQ.value.forEach((row) => {
      const pl = row.get(PointLight);
      const ps = row.get(PointLightShadow);
      if (!(pl.intensity > 0) || (ps.shadowIntensity ?? 1) <= 0) return;
      hasPointShadow = true;
      const tr = row.get(Transform);
      const r = Number.isFinite(pl.range) && pl.range > 0 ? pl.range : 1e6;
      localSpheres.push({ x: tr.pos[0] ?? 0, y: tr.pos[1] ?? 0, z: tr.pos[2] ?? 0, r });
    });
  }
  const spotQ = world.query({ read: [SpotLight, Transform] });
  if (spotQ.ok) {
    spotQ.value.forEach((row) => {
      const sl = row.get(SpotLight);
      if (sl.castShadow !== true || !(sl.intensity > 0) || (sl.shadowIntensity ?? 1) <= 0) return;
      const tr = row.get(Transform);
      const r = Number.isFinite(sl.range) && sl.range > 0 ? sl.range : 1e6;
      localSpheres.push({ x: tr.pos[0] ?? 0, y: tr.pos[1] ?? 0, z: tr.pos[2] ?? 0, r });
    });
  }
  // Physical-atmosphere skylight publishes a 6-layer cubemap without a 2D PMREM atlas.
  // The dedicated rgba8unorm forward-screen-shadow receiver only binds a 2D prefilterMap,
  // so cubemap-only IBL is only compatible with the r8unorm sceneReceiver (no inline AO or
  // packed local shadow channels).
  const hasCubemapOnlyIbl = worldHasPhysicalAtmosphereIbl(world);
  if (hasCubemapOnlyIbl && localSpheres.length > 0) {
    return {
      eligible: false,
      reason: 'coverage',
      hasDirectionalShadow: false,
      hasPointShadow: false,
      localShadowCount: 0,
      inlineAoPossible: false,
    };
  }
  // Check greedy channel packing with AO reserving channel A
  const fitsWithAo = localShadowsFitWithAo(
    localSpheres,
    hasDirectionalShadow,
    hasPointShadow,
    pointShadowsPublished,
  );
  const inlineAoPossible =
    !hasCubemapOnlyIbl && fitsWithAo && (hasDirectionalShadow || localSpheres.length > 0);
  return {
    eligible: true,
    reason: undefined,
    hasDirectionalShadow,
    hasPointShadow,
    localShadowCount: localSpheres.length,
    inlineAoPossible,
  };
}

function countRequestedLocalLights(world: World | undefined): number {
  if (world === undefined) return 0;
  let requested = 0;
  const pq = world.query({ with: [PointLight] });
  if (pq.ok) {
    pq.value.forEach(() => {
      requested += 1;
    });
  }
  const sq = world.query({ with: [SpotLight] });
  if (sq.ok) {
    sq.value.forEach(() => {
      requested += 1;
    });
  }
  return requested;
}

function resolveClusterTransportAndProducer(
  requested: number,
  rhiBackend: 'webgpu' | 'wgpu-webgl2',
  compute: boolean,
  storageBuffer: boolean,
) {
  const useCpuTexture = rhiBackend === 'wgpu-webgl2' || !storageBuffer;
  const transport =
    requested === 0
      ? ('not-required' as const)
      : useCpuTexture
        ? ('cpu-texture' as const)
        : compute
          ? ('compute-storage' as const)
          : ('cpu-storage' as const);
  const producer =
    transport === 'not-required'
      ? ('none' as const)
      : transport === 'compute-storage'
        ? ('gpu-compute' as const)
        : ('cpu' as const);
  return { transport, producer };
}

function resolveAoUnavailableReason(aoRequested: boolean, profile: RenderProfile) {
  if (!aoRequested || profile.renderPath === 'deferred') return undefined;
  if (profile.directOutput === true) return 'forward-direct-output' as const;
  if (profile.forwardPrepass === false) return 'forward-prepass-disabled' as const;
  return undefined;
}

function resolveAoExecutionMode(
  profile: RenderProfile,
  rhiBackend: 'webgpu' | 'wgpu-webgl2',
  compute: boolean,
  gtaoState: CompatGtaoState | undefined,
  isGtao: boolean,
): 'compute' | 'fragment' {
  const canCompute = compute && rhiBackend !== 'wgpu-webgl2';
  if (isGtao) {
    if (gtaoState?.executionOverride === 'fragment') return 'fragment';
    return canCompute ? 'compute' : 'fragment';
  }
  return profile.renderPath === 'deferred' && canCompute ? 'compute' : 'fragment';
}

function resolveAoPasses(
  aoActive: boolean,
  isGtao: boolean,
  aoExecution: 'compute' | 'fragment',
  aoResolved: ReturnType<typeof readEffectiveAmbientOcclusion>,
): readonly string[] {
  if (!aoActive) return [];
  if (isGtao) {
    return [
      aoExecution === 'compute' ? 'gtao-calc-compute' : 'gtao-calc',
      ...(aoResolved.spatialFilter ? ['gtao-spatial'] : []),
      ...(aoResolved.temporalFilter ? ['gtao-temporal'] : []),
      'gtao-resolve',
    ];
  }
  return ['ssao-calc', 'ssao-smooth'];
}

function buildAmbientOcclusionInspection(params: {
  readonly world: World | undefined;
  readonly profile: RenderProfile;
  readonly rhiBackend: 'webgpu' | 'wgpu-webgl2';
  readonly compute: boolean;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly graphGeneration?: number | undefined;
  readonly gtaoState?: CompatGtaoState | undefined;
  readonly forwardScreenShadowAoChannel?: boolean | undefined;
}) {
  const aoRequested = isAmbientOcclusionActive(params.world, params.profile, params.gtaoState);
  const aoUnavailableReason = resolveAoUnavailableReason(aoRequested, params.profile);
  const aoActive = aoRequested && aoUnavailableReason === undefined;
  const aoResolved = readEffectiveAmbientOcclusion(params.world, params.profile);
  const isGtao = aoResolved.method === 'gtao';
  const aoExecution = resolveAoExecutionMode(
    params.profile,
    params.rhiBackend,
    params.compute,
    params.gtaoState,
    isGtao,
  );
  const aoPasses = resolveAoPasses(aoActive, isGtao, aoExecution, aoResolved);
  const effectiveMethod = aoResolved.method;
  return Object.freeze({
    status: aoActive
      ? ('active' as const)
      : aoUnavailableReason !== undefined
        ? ('requested-unavailable' as const)
        : ('off' as const),
    ...(aoUnavailableReason === undefined ? {} : { reason: aoUnavailableReason }),
    method: aoResolved.method,
    algorithm: effectiveMethod,
    execution: aoExecution,
    requestedMethod: aoResolved.method,
    effectiveMethod,
    levels: aoResolved.levels,
    input: Object.freeze({
      normalSchema:
        params.profile.renderPath === 'deferred'
          ? ('gbuffer-normal-v2' as const)
          : ('depth-reconstruction' as const),
    }),
    output: Object.freeze({
      ...(params.width !== undefined && params.height !== undefined
        ? { extent: Object.freeze({ width: params.width, height: params.height }) }
        : {}),
      filteredFormat: 'r8unorm' as const,
      clusterRegionBytes: 0,
      ...(params.forwardScreenShadowAoChannel === true ? { channel: 'a' as const } : {}),
    }),
    passes: Object.freeze(aoPasses),
    ...(params.graphGeneration === undefined ? {} : { graphGeneration: params.graphGeneration }),
    historyFrames: aoActive ? (params.gtaoState?.historyFrames ?? 0) : 0,
    numerical: Object.freeze({
      intensity: aoResolved.intensity,
      quality: aoResolved.quality,
      radius: aoResolved.radius,
      spatialFilter: aoResolved.spatialFilter,
    }),
  });
}

function buildClusterStatsMetrics(
  requested: number,
  maxLights: number,
  stats: ReturnType<KernelRenderHost['getLastClusterLightingStats']> | undefined,
) {
  const statsMatches = stats?.active === true && stats.requestedLocalLights === requested;
  const admitted = statsMatches ? stats.admittedLocalLights : Math.min(requested, maxLights);
  const droppedLocalLights = statsMatches
    ? stats.droppedLocalLights
    : Math.max(0, requested - admitted);
  const activeStats = requested === 0 ? undefined : stats;
  return {
    admitted,
    droppedLocalLights,
    clusterEntryCapK: activeStats?.clusterEntryCapK ?? null,
    droppedClusterEntries: activeStats?.droppedClusterEntries ?? 0,
    indexCount: activeStats?.indexCount ?? 0,
    occupied: activeStats?.occupied ?? 0,
    clusterGridBytes: activeStats?.clusterGridBytes ?? 0,
    lightIndexListBytes: activeStats?.lightIndexListBytes ?? 0,
    lightDataBytes: activeStats?.lightDataBytes ?? 0,
    lightBoundsBytes: activeStats?.lightBoundsBytes ?? 0,
  };
}

function buildStandardLightingInspection(params: {
  readonly world: World | undefined;
  readonly profile: RenderProfile;
  readonly rhiBackend: 'webgpu' | 'wgpu-webgl2';
  readonly compute: boolean;
  readonly storageBuffer: boolean;
  readonly shadowedLocalLights: number;
  readonly clusterStats?: ReturnType<KernelRenderHost['getLastClusterLightingStats']> | undefined;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly graphGeneration?: number | undefined;
  readonly gtaoState?: CompatGtaoState | undefined;
  readonly forwardScreenShadowAoChannel?: boolean | undefined;
}) {
  const requested = countRequestedLocalLights(params.world);
  const rawMax = params.profile.lightCount;
  const maxLights =
    typeof rawMax === 'number' && Number.isFinite(rawMax) && rawMax >= 0
      ? Math.trunc(rawMax)
      : 1024;
  const metrics = buildClusterStatsMetrics(requested, maxLights, params.clusterStats);
  const { transport, producer } = resolveClusterTransportAndProducer(
    requested,
    params.rhiBackend,
    params.compute,
    params.storageBuffer,
  );
  const grid = params.clusterStats?.grid ?? { x: 16, y: 9, z: 24 };
  return Object.freeze({
    renderPath:
      params.profile.renderPath === 'deferred' ? ('deferred' as const) : ('forward' as const),
    transport,
    producer,
    requested,
    admitted: metrics.admitted,
    droppedLocalLights: metrics.droppedLocalLights,
    clusterEntryCapK: metrics.clusterEntryCapK,
    droppedClusterEntries: metrics.droppedClusterEntries,
    shadowed: params.shadowedLocalLights,
    maxLights,
    indexCount: metrics.indexCount,
    occupied: metrics.occupied,
    clusterGridBytes: metrics.clusterGridBytes,
    lightIndexListBytes: metrics.lightIndexListBytes,
    lightDataBytes: metrics.lightDataBytes,
    lightBoundsBytes: metrics.lightBoundsBytes,
    grid: Object.freeze({ x: grid.x, y: grid.y, z: grid.z }),
    ambientOcclusion: buildAmbientOcclusionInspection(params),
  });
}

function buildDirectionalShadowInspection(
  world: World | undefined,
  rhiBackend: 'webgpu' | 'wgpu-webgl2',
  graphGeneration: number,
  deviceGeneration: number,
  profile: RenderProfile,
  pcssActive = false,
  width = 1,
  height = 1,
  shadowedLocalLights = 0,
  forwardScreenState?: ReturnType<KernelRenderHost['getLastForwardScreenShadowState']>,
) {
  let requested: 'off' | (typeof DIRECTIONAL_FILTER_LABELS)[number] = 'off';
  let mapSize = 0;
  let shadowAngularRadius = 0;
  let maxPenumbraTexels = 32;
  let writerPasses = 0;
  let contactActive = false;
  let cameraHasClippingPlanes = false;
  let cameraUsesMsaa = false;
  let hasSkinnedShadowReceiver = false;
  if (world !== undefined) {
    const qRes = world.query({ read: [DirectionalLight] });
    if (qRes.ok) {
      let found = false;
      qRes.value.forEach((row) => {
        if (found) return;
        found = true;
        const dl = row.get(DirectionalLight);
        if (dl.castShadow !== true) return;
        const filter = resolveDirectionalShadowFilter(
          Math.round(dl.shadowFilter),
          profile.quality?.defaultDirectionalShadowFilter,
        );
        requested = DIRECTIONAL_FILTER_LABELS[filter] ?? 'pcfVogel';
        mapSize = Math.max(1, Math.round(dl.mapSize || 2048));
        shadowAngularRadius = Number.isFinite(dl.sourceAngle)
          ? 0.5 * Math.max(0, dl.sourceAngle) * (Math.PI / 180)
          : 0.5 * 0.5357 * (Math.PI / 180);
        maxPenumbraTexels = Number.isFinite(dl.maxPenumbraTexels) ? dl.maxPenumbraTexels : 32;
        writerPasses = Math.max(1, Math.min(4, Math.round(dl.cascadeCount || 1)));
        if (
          hasPositiveDirectionalRadiance(dl) &&
          isActiveContactShadowLength(dl.contactShadowLength, profile)
        ) {
          contactActive = true;
        }
      });
    }
    const camQ = world.query({ read: [Camera], optional: [ClippingPlanes] });
    if (camQ.ok) {
      camQ.value.forEach((row) => {
        const cam = row.get(Camera);
        const aa = resolveCameraAntialias(Math.round(cam.antialias), profile.defaultAntialias);
        if (aa === ANTIALIAS_MSAA || aa === ANTIALIAS_MSAA_FXAA) cameraUsesMsaa = true;
        const clip = row.get(ClippingPlanes);
        if (clip !== undefined && Math.round(clip.count) > 0) cameraHasClippingPlanes = true;
      });
    }
    const skinQ = world.query({ read: [MeshRenderer], with: [Skin] });
    if (skinQ.ok) {
      skinQ.value.forEach(() => {
        hasSkinnedShadowReceiver = true;
      });
    }
  }
  const aoActive = isAmbientOcclusionActive(world, profile);
  const projectedLights = (requested !== 'off' ? 1 : 0) + shadowedLocalLights;
  let forwardReceiver: Readonly<Record<string, unknown>>;
  if (profile.renderPath !== 'forward') {
    forwardReceiver = {
      mode: 'deferred',
      status: 'accepted',
      spotFilter:
        (profile as { readonly forwardShadowSpotFilter?: string }).forwardShadowSpotFilter ?? 'pcf',
      viewFade:
        (profile as { readonly forwardShadowViewFade?: boolean }).forwardShadowViewFade === true,
    };
  } else if (cameraUsesMsaa) {
    forwardReceiver = { mode: 'raw', reason: 'capability' };
  } else if (cameraHasClippingPlanes || hasSkinnedShadowReceiver) {
    forwardReceiver = { mode: 'raw', reason: 'coverage' };
  } else if (forwardScreenState?.config?.enabled === true) {
    const cfg = forwardScreenState.config;
    const plan = cfg.plan;
    const hasPunctual = plan.lights.length > 0;
    forwardReceiver = {
      mode: 'screen',
      format: cfg.format,
      width,
      height,
      ...(!cfg.directional ? { directional: false } : {}),
      ...(cfg.contact ? { contact: true } : {}),
      ...(cfg.ambientOcclusion ? { ambientOcclusion: true } : {}),
      projectedLights: (cfg.directional ? 1 : 0) + plan.lights.length,
      ...(hasPunctual
        ? {
            punctual: {
              channelCount: plan.channelCount,
              point: plan.point,
              spot: cfg.spotMode,
              lights: plan.lights.map((l) => ({
                slot: l.slot,
                ...(l.entity === undefined ? {} : { entity: l.entity }),
                kind: l.kind,
                channel: l.channel,
                ...(l.fade === 1 ? {} : { fade: l.fade }),
              })),
            },
          }
        : {}),
    };
  } else if (forwardScreenState?.fallbackReason !== undefined) {
    forwardReceiver = { mode: 'raw', reason: forwardScreenState.fallbackReason };
  } else if (requested !== 'off') {
    forwardReceiver = {
      mode: 'screen',
      format: aoActive ? 'rgba8unorm' : 'r8unorm',
      width,
      height,
      projectedLights,
      ...(contactActive ? { contact: true } : {}),
      ...(aoActive ? { ambientOcclusion: true } : {}),
    };
  } else {
    forwardReceiver = { mode: 'raw', reason: 'inactive' };
  }
  const effectiveRequested =
    requested === 'off'
      ? ('off' as const)
      : !pcssActive &&
          rhiBackend === 'wgpu-webgl2' &&
          (requested === 'pcssMedium' || requested === 'pcssHigh')
        ? ('pcf5' as const)
        : requested;
  return projectDirectionalShadowInspectionSource({
    requested: effectiveRequested,
    candidate: 'accepted',
    shadowReady: requested !== 'off',
    cascadeCount: writerPasses,
    mapSize,
    shadowMapBytes: writerPasses * mapSize * mapSize * 4,
    writerPasses,
    shadowAngularRadius,
    maxPenumbraTexels,
    deviceGeneration,
    graphGeneration,
    forwardReceiver,
  });
}

const CAMERA_ANTIALIAS_LABELS = [
  'none',
  'fxaa',
  'taa',
  'msaa',
  'temporal-upscaler',
  'smaa',
  'msaa-fxaa',
] as const;

function usesMsaa(antialias: string): boolean {
  return antialias === 'msaa' || antialias === 'msaa-fxaa' || antialias === 'msaa+fxaa';
}

export function readCameraEntityAntialiasLabel(
  world: World,
  cameraEntity: EntityHandle,
  defaultAntialias?: number | undefined,
): string {
  const raw = Math.round(
    world[worldRead].getFieldValue(cameraEntity, Camera, 'antialias') ?? ANTIALIAS_INHERIT,
  );
  const resolved = resolveCameraAntialias(raw, defaultAntialias);
  return CAMERA_ANTIALIAS_LABELS[resolved] ?? 'none';
}

export function resolveCameraAntialiasLabel(
  world: World | undefined,
  cameraEntityKey?: number | undefined,
  defaultAntialias?: number | undefined,
): string {
  if (world === undefined) return 'none';
  if (cameraEntityKey !== undefined) {
    const camEntity = cameraEntityKey as EntityHandle;
    if (!world.hasComponent(camEntity, Camera)) return 'none';
    return readCameraAntialiasLabelFromRead(world[worldRead], camEntity, defaultAntialias);
  }
  const qRes = world.query({ read: [Camera] });
  if (!qRes.ok) return 'none';
  let result = 'none';
  let found = false;
  qRes.value.forEach((row) => {
    if (found) return;
    if (cameraEntityKey !== undefined && Number(row.entity) !== cameraEntityKey) return;
    if (
      cameraEntityKey === undefined &&
      (world[worldRead].getFieldValue(row.entity, Camera, 'target') ?? 0) !== 0
    )
      return;
    found = true;
    const raw = Math.round(
      world[worldRead].getFieldValue(row.entity, Camera, 'antialias') ?? ANTIALIAS_INHERIT,
    );
    const resolved = resolveCameraAntialias(raw, defaultAntialias);
    result = CAMERA_ANTIALIAS_LABELS[resolved] ?? 'none';
  });
  return result;
}

const VISIBILITY_READ_QUERY = Object.freeze({ read: Object.freeze([Visibility] as const) });

export function countExplicitlyHiddenEntities(world: World | undefined): number {
  if (world === undefined) return 0;
  const qRes = world.query(VISIBILITY_READ_QUERY);
  if (!qRes.ok) return 0;
  const read = world[worldRead];
  let count = 0;
  qRes.value.forEach((row) => {
    if (read.getFieldValue(row.entity, Visibility, 'state') === VisibilityStateValue.hidden) {
      count += 1;
    }
  });
  return count;
}

function buildAutoExposureInspection(
  world: World | undefined,
  frameId: number,
  executedPasses: readonly string[],
) {
  if (world === undefined) return undefined;
  const qRes = world.query({ read: [Camera] });
  if (!qRes.ok) return undefined;
  const active = getActiveCamera(world)?.entity;
  const aePassCount = executedPasses.filter((name) => name.startsWith('auto-exposure-')).length;
  const compute = executedPasses.includes('auto-exposure-meter');
  const raster = executedPasses.includes('auto-exposure-adapt-raster');
  const committed = frameId > 0 && (compute || raster);
  let result:
    | (Pick<
        NonNullable<RenderInspection['output']['autoExposure']>,
        'requested' | 'actual' | 'actualState' | 'fallback' | 'cost' | 'receipt'
      > & { readonly histogramMode: boolean })
    | undefined;
  qRes.value.forEach((row) => {
    if (result !== undefined || (active !== undefined && row.entity !== active)) return;
    const cam = row.get(Camera);
    if (cam.exposureMode !== CAMERA_EXPOSURE_MODE_AUTO || cam.postProcessing === false) return;
    result = {
      requested: cameraExposureFromColumns(cam),
      actual: null,
      actualState: committed ? 'gpu-resident' : 'fallback',
      fallback: cam.exposure,
      histogramMode: compute || raster,
      cost: {
        histogramBytes: compute
          ? AUTO_EXPOSURE_HISTOGRAM_BYTES
          : raster
            ? AUTO_EXPOSURE_RASTER_HISTOGRAM_BYTES
            : 0,
        passCount: aePassCount,
        physicalPassCount: aePassCount,
      },
      receipt: { frameId, committed },
    };
  });
  return result;
}

function inspectWorldLutAndPostFlags(
  world: World | undefined,
  defaultAntialias?: number | undefined,
): {
  readonly lutHandle: number;
  readonly hasFxaa: boolean;
  readonly hasDof: boolean;
  readonly hasVolumetricFog: boolean;
} {
  let lutHandle = 0;
  let hasFxaa = false;
  let hasDof = false;
  let hasVolumetricFog = false;
  if (world === undefined) return { lutHandle, hasFxaa, hasDof, hasVolumetricFog };
  const cq = world.query({ read: [Camera], optional: [DepthOfField] });
  if (cq.ok) {
    let found = false;
    cq.value.forEach((row) => {
      if (found) return;
      const cam = row.get(Camera);
      if ((cam.target ?? 0) !== 0) return;
      found = true;
      const rawLut = typeof cam.colorLut === 'number' ? cam.colorLut : 0;
      const rawStr = Number.isFinite(cam.colorLutStrength) ? cam.colorLutStrength : 1;
      if (rawLut > 0 && rawStr > 0) lutHandle = rawLut;
      const aa = resolveCameraAntialias(cam.antialias, defaultAntialias);
      hasFxaa =
        cam.postProcessing !== false && (aa === ANTIALIAS_FXAA || aa === ANTIALIAS_MSAA_FXAA);
      hasDof = row.get(DepthOfField) !== undefined;
    });
  }
  const vq = world.query({ read: [VolumetricFog] });
  if (vq.ok) {
    vq.value.forEach(() => {
      hasVolumetricFog = true;
    });
  }
  return { lutHandle, hasFxaa, hasDof, hasVolumetricFog };
}

function buildOutputInspection(params: {
  readonly surfaceProfile: KernelRuntimeRenderer['surfaceProfile'];
  readonly grade:
    | {
        readonly format: GPUTextureFormat;
        readonly width: number;
        readonly height: number;
        readonly sampleCount: number;
        readonly derivedUsage: number;
      }
    | undefined;
  readonly state: 'alive' | 'device-lost' | 'recovering' | 'disposed';
  readonly surfaceAvailable: boolean;
  readonly frameId: number;
  readonly deviceGeneration: number;
  readonly outputFormat: GPUTextureFormat;
  readonly outputColorSpaceReport: OutputColorSpaceReport;
  readonly passNames: readonly string[];
  readonly world: World | undefined;
  readonly defaultAntialias?: number | undefined;
  readonly lastObservationDomains: readonly CompatObservationDomain[];
}) {
  const autoExposure = buildAutoExposureInspection(params.world, params.frameId, params.passNames);
  const postFlags = inspectWorldLutAndPostFlags(params.world, params.defaultAntialias);
  const graphPassNames = mapCompatOutputGraphPassNames(
    params.passNames,
    params.lastObservationDomains,
  );
  const surfaceStorage = params.outputFormat;
  const surfaceDisplay =
    surfaceStorage === 'bgra8unorm'
      ? 'bgra8unorm-srgb'
      : surfaceStorage === 'rgba8unorm'
        ? 'rgba8unorm-srgb'
        : surfaceStorage;
  const displayEncoded = params.state === 'alive' && params.surfaceAvailable && params.frameId > 0;
  return {
    ...(autoExposure === undefined ? {} : { autoExposure }),
    displayEncoded,
    ...(params.surfaceProfile === undefined ? {} : { surfaceProfile: params.surfaceProfile }),
    intermediateFormat: params.grade?.format ?? 'rgba16float',
    colorSpace: params.outputColorSpaceReport,
    graphPassNames,
    surfaceStorage,
    surfaceDisplay,
    endpoint: 'surface.storage.raw' as const,
    capability: displayEncoded ? ('rgba16float-renderable' as const) : ('unavailable' as const),
    standardOutputColor: {
      format: params.grade?.format ?? surfaceStorage,
      ...(params.grade === undefined
        ? {}
        : {
            width: params.grade.width,
            height: params.grade.height,
            sampleCount: params.grade.sampleCount,
            usage: params.grade.derivedUsage,
          }),
      domain: displayEncoded ? ('display-encoded' as const) : ('linear-ldr' as const),
    },
    standardLut: {
      sourceKey: postFlags.lutHandle > 0 ? `lut:${postFlags.lutHandle}` : null,
      deviceEpoch: params.deviceGeneration,
    },
    presentationProof: {
      frameId: params.frameId,
      surfaceStorage,
      surfaceDisplay,
      displayEncoded,
    },
    error: displayEncoded
      ? undefined
      : {
          code: 'inspection-facts-unavailable' as const,
          expected: 'a committed graph writes an encoded surface endpoint',
          hint: 'draw a frame before consuming output inspection facts',
        },
  };
}

export interface CompatInspectOptions {
  readonly fields?: readonly string[] | undefined;
  readonly receipt?:
    | {
        readonly frameId: number;
        readonly deviceGeneration: number;
        readonly graphGeneration?: number | undefined;
      }
    | undefined;
}

export function resolveCompatRhiBackend(
  deviceCaps: KernelDeviceCaps | undefined,
  backendKind: KernelRuntimeRenderer['backendKind'],
): 'wgpu-webgl2' | 'webgpu' {
  return deviceCaps?.backendKind === 'wgpu-webgl2' || backendKind === 'wgpu-webgl2'
    ? 'wgpu-webgl2'
    : 'webgpu';
}

export function resolveCompatHasCompute(
  deviceCaps: KernelDeviceCaps | undefined,
  rhiBackend: 'wgpu-webgl2' | 'webgpu',
): boolean {
  return deviceCaps?.compute ?? rhiBackend === 'webgpu';
}

export function resolveCompatHasStorageTexture(
  deviceCaps: KernelDeviceCaps | undefined,
  rhiBackend: 'wgpu-webgl2' | 'webgpu',
): boolean {
  return (
    (deviceCaps as { readonly storageTexture?: boolean } | undefined)?.storageTexture ??
    rhiBackend === 'webgpu'
  );
}

export function resolveCompatRasterTemporalUpscaler(
  deviceCaps: KernelDeviceCaps | undefined,
  backendKind: KernelRuntimeRenderer['backendKind'],
): boolean {
  const rhiBackend = resolveCompatRhiBackend(deviceCaps, backendKind);
  return (
    !resolveCompatHasCompute(deviceCaps, rhiBackend) ||
    !resolveCompatHasStorageTexture(deviceCaps, rhiBackend)
  );
}

export function buildCompatCapabilities(
  deviceCaps: KernelDeviceCaps | undefined,
  backendKind: KernelRuntimeRenderer['backendKind'],
) {
  const rhiBackend = resolveCompatRhiBackend(deviceCaps, backendKind);
  return {
    rhiBackend,
    capabilities: {
      backendKind: deviceCaps?.backendKind ?? rhiBackend,
      compute: resolveCompatHasCompute(deviceCaps, rhiBackend),
      storageTexture: resolveCompatHasStorageTexture(deviceCaps, rhiBackend),
      rayQuery: deviceCaps?.rayQuery ?? false,
      storageBuffer: deviceCaps?.storageBuffer ?? rhiBackend !== 'wgpu-webgl2',
      rgba16floatRenderable: deviceCaps?.rgba16floatRenderable ?? true,
      rg11b10ufloatRenderable: deviceCaps?.rg11b10ufloatRenderable ?? false,
      textureCompressionBc: deviceCaps?.textureCompressionBc === true,
      textureCompressionAstc: deviceCaps?.textureCompressionAstc === true,
      textureCompressionEtc2: deviceCaps?.textureCompressionEtc2 === true,
      timestampQuery: deviceCaps?.timestampQuery === true,
      timestampPeriodNanoseconds: deviceCaps?.timestampPeriodNanoseconds ?? null,
      ...(deviceCaps?.samplerAliasing === undefined
        ? {}
        : { samplerAliasing: deviceCaps.samplerAliasing }),
    },
  };
}

function buildOptionalPostEffectInspection(
  dofInspection: ReturnType<KernelRenderHost['inspectDepthOfField']>,
  volumetricFog: CompatVolumetricFogInspection,
) {
  return {
    depthOfField: dofInspection,
    volumetricFog,
  };
}

function buildCompatVisibilityBufferInspection(host: KernelRenderHost): {
  readonly visibilityBuffer?: ReturnType<
    NonNullable<KernelRenderHost['getVisibilityBufferDiagnostics']>
  >;
} {
  const vb = host.getVisibilityBufferDiagnostics?.();
  return vb !== undefined && (vb.requested || vb.active) ? { visibilityBuffer: vb } : {};
}

function buildCompatClusterLodInspection(host: KernelRenderHost): {
  readonly clusterLod?: ReturnType<NonNullable<KernelRenderHost['getClusterLodDiagnostics']>>;
} {
  const cl = host.getClusterLodDiagnostics?.();
  return cl !== undefined && (cl.enabled || cl.active) ? { clusterLod: cl } : {};
}

function buildCompatVirtualShadowMapInspection(host: KernelRenderHost): {
  readonly virtualShadowMap?: ReturnType<
    NonNullable<KernelRenderHost['getVirtualShadowMapDiagnostics']>
  >;
} {
  const vsm = host.getVirtualShadowMapDiagnostics?.();
  return vsm !== undefined && (vsm.enabled || vsm.active) ? { virtualShadowMap: vsm } : {};
}

function buildCompatDeviceMemoryInspection(host: KernelRenderHost): {
  readonly deviceMemory?: { readonly kernelBytes: number };
} {
  const kernelBytes = host.deviceMemoryBytes();
  return kernelBytes === undefined ? {} : { deviceMemory: Object.freeze({ kernelBytes }) };
}

function isCompatSsrAdmitted(
  world: World | undefined,
  profile: RenderProfile,
  ssrDependencies: ReturnType<typeof buildSsrDependenciesInspection>,
  backendKind: KernelRuntimeRenderer['backendKind'],
  deviceCaps: KernelDeviceCaps | undefined,
): boolean {
  return (
    worldHasActiveSsr(world) &&
    profile.directOutput !== true &&
    (profile.renderPath === 'deferred' || profile.forwardPrepass !== false) &&
    (ssrDependencies.status === 'admitted' ||
      backendKind === 'wgpu-webgl2' ||
      deviceCaps?.backendKind === 'wgpu-webgl2')
  );
}

/**
 * Lifecycle facts of the kernel-owned producers that report them. A producer that was refused
 * everything it was asked for is `failed`; its issues are in `inspection`.
 */
function buildCompatGeometryInventoryInspection(
  host: KernelRenderHost,
  world: World | undefined,
  frameId: number,
  deviceGeneration: number,
  graphGeneration: number,
  inspectOpts: CompatInspectOptions | undefined,
): { readonly geometryInventory?: ReturnType<KernelRenderHost['getSceneGeometryInventory']> } {
  if (inspectOpts?.fields?.includes('geometryInventory') !== true) return {};
  const receipt =
    inspectOpts?.receipt ??
    (frameId > 0 ? { frameId, deviceGeneration, graphGeneration } : undefined);
  const inv = host.getSceneGeometryInventory?.({ world, receipt });
  return inv !== undefined ? { geometryInventory: inv } : {};
}

function resolveInspectedPasses(
  host: KernelRenderHost,
  graph: ReturnType<KernelRenderHost['inspectGraph']>,
) {
  const executed = host.getExecutedPassNames();
  return executed.length > 0 ? executed : (graph?.passes.map((p) => p.name) ?? []);
}

function resolveCompatEffectiveAntialias(
  host: KernelRenderHost,
  profile: RenderProfile,
  world: World | undefined,
  temporalSnapshot: CompatTemporalSubmittedSnapshot | undefined,
): {
  readonly effectiveDefaultAa: number | undefined;
  readonly antialias: ReturnType<typeof resolveCameraAntialiasLabel>;
} {
  const effectiveDefaultAa = host.getDefaultAntialias() ?? profile.defaultAntialias;
  return {
    effectiveDefaultAa,
    antialias:
      temporalSnapshot?.antialias ??
      resolveCameraAntialiasLabel(world, undefined, effectiveDefaultAa),
  };
}

function buildCompatInstalledPluginSlotsField(
  host: KernelRenderHost,
): Pick<RenderInspection, 'installedPluginSlots'> {
  return typeof host.getInstalledRenderPluginSlots === 'function'
    ? { installedPluginSlots: Object.freeze(host.getInstalledRenderPluginSlots()) }
    : {};
}

function buildCompatDeviceInfoField(
  deviceGeneration: number,
  adapterInfo: KernelAdapterInfo | undefined,
  isSoftwareAdapter: boolean | undefined,
): Pick<RenderInspection, 'deviceInfo'> {
  if (adapterInfo === undefined && isSoftwareAdapter !== true) return {};
  return {
    deviceInfo: Object.freeze({
      deviceGeneration,
      adapterInfo: Object.freeze({
        vendor: adapterInfo?.vendor ?? '',
        architecture: adapterInfo?.architecture ?? '',
        device: adapterInfo?.device ?? '',
        description: adapterInfo?.description ?? '',
        isFallbackAdapter:
          adapterInfo?.isFallbackAdapter ?? (isSoftwareAdapter === true ? true : null),
      }),
    }),
  };
}

export function createCompatInspection(params: {
  readonly state: 'alive' | 'device-lost' | 'recovering' | 'disposed';
  readonly surfaceAvailable: boolean;
  readonly frameId: number;
  readonly deviceGeneration: number;
  readonly graphGeneration: number;
  readonly pendingCompletionCount: number;
  readonly backendKind: KernelRuntimeRenderer['backendKind'];
  readonly outputFormat: GPUTextureFormat;
  readonly surfaceProfile?: KernelRuntimeRenderer['surfaceProfile'];
  readonly outputColorSpaceReport: OutputColorSpaceReport;
  readonly deviceCaps: KernelDeviceCaps | undefined;
  readonly deviceLimits?: Readonly<Record<string, number>> | undefined;
  readonly adapterInfo?: KernelAdapterInfo | undefined;
  readonly isSoftwareAdapter?: boolean | undefined;
  readonly viewportOutput: ViewportOutputInspection;
  readonly profile: RenderProfile;
  readonly features: readonly string[];
  readonly assets: AssetRegistry;
  readonly sceneExtras: CompatSceneExtrasSnapshot;
  readonly host: KernelRenderHost;
  readonly world: World | undefined;
  readonly width: number;
  readonly height: number;
  readonly staticShadowBudgetBytes: number;
  readonly staticShadowInvalidationReason: string | undefined;
  readonly ssrIdentity: SsrAdmissionIdentity | undefined;
  readonly ssrProbe: SsrFormatProbeState;
  readonly captureReflectionFallbackReadback: boolean;
  readonly textureGeneration: TextureGenerationTracker;
  readonly inspectOpts: CompatInspectOptions | undefined;
  readonly pipelineCollectionHolder: { handle: { dispose(): void } | undefined };
  readonly observationStats: {
    readonly liveByteLength: number;
    readonly liveCount: number;
    readonly allocationCount: number;
    readonly peakLiveCount: number;
    readonly readbackCount: number;
    readonly mapCount: number;
  };
  readonly frameRetention: KernelFrameRetentionSnapshot;
  readonly lastObservationDomains: readonly CompatObservationDomain[];
  readonly dynamicGeometryInspection: ReturnType<
    ReturnType<typeof createKernelDynamicGeometryController>['inspect']
  >;
  readonly volumetricFog: CompatVolumetricFogInspection;
  readonly committedPerFramePassNames: readonly string[] | undefined;
  readonly committedCameraViews:
    | ReturnType<KernelCompatTargetRegistry['inspectCameraViews']>
    | undefined;
  readonly targetRegistry: KernelCompatTargetRegistry;
  readonly temporalSnapshot: CompatTemporalSubmittedSnapshot | undefined;
  readonly gtaoState: CompatGtaoState;
  readonly lastRequestedLane: 'automatic' | 'direct' | 'gpu-driven';
  readonly staleLossEvents?: number | undefined;
}): RenderInspection {
  if (isGiOnlyInspectRequest(params.inspectOpts)) {
    return {
      gi: params.host.getGiDiagnostics(),
    } as unknown as RenderInspection;
  }
  const { rhiBackend, capabilities } = buildCompatCapabilities(
    params.deviceCaps,
    params.backendKind,
  );
  const graph = params.host.inspectGraph();
  const rawPasses = resolveInspectedPasses(params.host, graph);
  const { effectiveDefaultAa, antialias } = resolveCompatEffectiveAntialias(
    params.host,
    params.profile,
    params.world,
    params.temporalSnapshot,
  );
  const temporalState = inspectWorldTemporalState(params.world, antialias);
  const hostStats = params.host.stats();
  const bloomInfo = buildBloomInspection(
    rawPasses,
    params.width,
    params.height,
    params.graphGeneration,
    params.world,
    isCompatGpuDrivenLane(params.lastRequestedLane, hostStats.supportsScene4Bgl),
  );
  const occlusionStatistics = params.host.occlusionStatistics();
  const subsystems = params.host.getSubsystemsStatus();
  const shadowMeta = collectShadowCastersMeta(params.world);
  const explicitlyHidden = countExplicitlyHiddenEntities(params.world);
  const basePerFramePasses = params.committedPerFramePassNames ?? bloomInfo.perFramePassNames;
  const perFramePassNames = appendCompatShadowPassNames(
    basePerFramePasses,
    shadowMeta.directionalCascades,
    shadowMeta.pointShadows,
  );
  const rasterTemporalUpscaler = !capabilities.compute || !capabilities.storageTexture;
  const cameraViews =
    params.committedCameraViews ??
    params.targetRegistry.inspectCameraViews(
      params.world,
      params.width,
      params.height,
      params.deviceGeneration,
      perFramePassNames,
      explicitlyHidden,
      rasterTemporalUpscaler,
    );
  const dofInspection = params.host.inspectDepthOfField();
  const ssrDependencies = buildSsrDependenciesInspection(
    params.ssrIdentity,
    params.ssrProbe,
    params.deviceGeneration,
  );
  const ssrAdmitted = isCompatSsrAdmitted(
    params.world,
    params.profile,
    ssrDependencies,
    params.backendKind,
    params.deviceCaps,
  );
  const output = buildOutputInspection({
    grade: graph?.resources?.find((resource) => resource.name === 'standard-grade-output'),
    surfaceProfile: params.surfaceProfile,
    state: params.state,
    surfaceAvailable: params.surfaceAvailable,
    frameId: params.frameId,
    deviceGeneration: params.deviceGeneration,
    outputFormat: params.outputFormat,
    outputColorSpaceReport: params.outputColorSpaceReport,
    passNames: perFramePassNames,
    world: params.world,
    defaultAntialias: effectiveDefaultAa,
    lastObservationDomains: params.lastObservationDomains,
  });
  return {
    state: params.state,
    surface: params.state === 'alive' && params.surfaceAvailable ? 'available' : 'released',
    renderArchitecture: 'kernel',
    features: params.features,
    ...(includesInspection(params.inspectOpts, 'featureGraph')
      ? {
          featureGraph: buildCompatFeatureGraphInspection(
            params.profile.renderPath,
            (graph as { readonly topologyKey?: string } | undefined)?.topologyKey,
            params.profile.renderPath === 'deferred' && params.profile.gbufferFormat === 'default'
              ? {
                  compactGbuffer: 'standard-gbuffer/4',
                  compactReceiver: detectCompactReceiverChannels(params.world),
                }
              : undefined,
            Math.max(1, params.graphGeneration),
          ),
        }
      : {}),
    renderGraphResourceAllocation: buildCompatRenderGraphAllocation(
      params.state === 'disposed' ? undefined : graph,
    ),
    renderGraphGenerationAllocation: (() => {
      const activeAllocation = buildCompatRenderGraphAllocation(
        params.state === 'disposed' ? undefined : graph,
      );
      return Object.freeze({
        unit: 'engine-allocation-bytes' as const,
        physicalResidency: 'unknown' as const,
        availability: 'complete' as const,
        unavailableGenerationCount: 0,
        entries:
          params.state === 'disposed' || params.frameId === 0
            ? Object.freeze([])
            : Object.freeze([
                Object.freeze({
                  generation: params.graphGeneration,
                  roles: Object.freeze(['active' as const]),
                  retirement: 'active' as const,
                  allocation: activeAllocation,
                }),
              ]),
        liveBytes: activeAllocation.liveBytes,
        pendingRetirementBytes: 0,
        peakBytes: activeAllocation.peakBytes,
        failedRetirementCount: 0,
        failedRetirementBytes: 0,
      });
    })(),
    views: cameraViews,
    frame: {
      frameId: params.frameId,
      deviceGeneration: params.deviceGeneration,
      pendingCompletionCount: params.pendingCompletionCount,
      width: params.width,
      height: params.height,
    },
    capabilities,
    ...buildCompatInstalledPluginSlotsField(params.host),
    ...buildCompatDeviceInfoField(
      params.deviceGeneration,
      params.adapterInfo,
      params.isSoftwareAdapter,
    ),
    // The device's own limits when its owner reports them.
    limits: params.deviceLimits ?? { maxTextureDimension2D: 8192 },
    output,
    ...buildOptionalPostEffectInspection(dofInspection, params.volumetricFog),
    iblBinding: Object.freeze({
      active:
        params.frameId > 0 && worldHasActiveSkylightEquirect(params.world)
          ? ('active' as const)
          : ('fallback' as const),
      deviceGeneration: params.deviceGeneration,
      frameId: params.frameId,
    }),
    observation: {
      observationId: 'kernel-compat',
      frameId: params.frameId,
      ...(output.surfaceProfile === undefined ? {} : { surfaceProfile: output.surfaceProfile }),
      ...(output.standardOutputColor.width === undefined
        ? {}
        : { standardOutputColor: output.standardOutputColor }),
      antialias,
      rgba16floatRenderable: capabilities.rgba16floatRenderable,
      passNames: bloomInfo.perFramePassNames,
      resourceStats: { ...params.observationStats },
    },
    visibilityStats: Object.freeze({ explicitlyHidden }),
    featureDiagnostics: params.host.getFeatureDiagnostics(),
    ...buildCompatVisibilityBufferInspection(params.host),
    ...buildCompatClusterLodInspection(params.host),
    ...buildCompatGeometryInventoryInspection(
      params.host,
      params.world,
      params.frameId,
      params.deviceGeneration,
      params.graphGeneration,
      params.inspectOpts,
    ),
    ...buildCompatVirtualShadowMapInspection(params.host),
    frustumStats: Object.freeze({ total: hostStats.objectCount, culled: 0 }),
    bindGroupCounts: Object.freeze({ createBindGroup: 0, cacheHits: 0, cacheMisses: 0 }),
    extendedLighting: Object.freeze({
      generation: params.deviceGeneration,
      candidate: `extendedLighting:generation-${params.deviceGeneration}`,
      accepted: `extendedLighting:generation-${params.deviceGeneration}`,
      lastKnownGood: `extendedLighting:generation-${params.deviceGeneration}`,
      failure: undefined,
      failureKeys: Object.freeze([]),
      resourceCount: params.host.extendedLightingResourceCount,
      uploadBytes: 0,
    }),
    shaderTemplates: params.assets.shaderRegistry?.programTemplateInspection(),
    instanceCollections: params.sceneExtras.instanceCollections,
    ablation: renderAblation(),
    profile: params.profile,
    lightShafts: params.host.inspectLightShafts(params.graphGeneration, params.deviceGeneration),
    viewConfiguration: (() => {
      const requestedAa = resolveCameraAntialiasLabel(params.world, undefined, effectiveDefaultAa);
      const isDirectOut =
        params.profile.renderPath !== 'deferred' && params.profile.directOutput === true;
      const effectiveAa = isDirectOut ? (usesMsaa(requestedAa) ? 'msaa' : 'none') : antialias;
      const effectivePath =
        params.profile.renderPath === 'deferred' ? ('deferred' as const) : ('forward' as const);
      const geometrySampleCount = usesMsaa(effectiveAa) ? 4 : 1;
      return Object.freeze({
        requested: Object.freeze({
          renderPath: params.profile.renderPath,
          antialias: requestedAa,
        }),
        effective: Object.freeze({
          renderPath: effectivePath,
          antialias: effectiveAa,
          geometrySampleCount,
        }),
      });
    })(),
    gi: params.host.getGiDiagnostics(),
    viewportOutput: params.viewportOutput,
    perFramePassNames,
    transparency: (() => {
      const isDirectOut =
        params.profile.renderPath !== 'deferred' && params.profile.directOutput === true;
      const resolved =
        !isDirectOut &&
        subsystems.oitRequestedMode === 'weighted-blended' &&
        (subsystems.oitActive || subsystems.oitAccumulatedDrawCount === 0)
          ? ('weighted-blended' as const)
          : ('sorted' as const);
      return Object.freeze({
        requested: subsystems.oitRequestedMode,
        resolved,
        ...(isDirectOut && subsystems.oitRequestedMode === 'weighted-blended'
          ? { reason: 'forward-direct-output' as const }
          : {}),
        accumulatedDrawCount: subsystems.oitAccumulatedDrawCount,
        sortedDrawCount: subsystems.oitSortedDrawCount,
        ineligible: subsystems.oitIneligible,
      });
    })(),
    bloom: bloomInfo.bloom,
    ...(subsystems.volumetricCloud.feature === undefined
      ? {}
      : { cloudLayer: subsystems.volumetricCloud.feature.views }),
    standardLighting: buildStandardLightingInspection({
      world: params.world,
      profile: params.profile,
      rhiBackend,
      compute: capabilities.compute,
      storageBuffer: capabilities.storageBuffer,
      shadowedLocalLights: shadowMeta.spotShadows + shadowMeta.pointShadows,
      clusterStats: params.host.getLastClusterLightingStats(),
      width: params.width,
      height: params.height,
      graphGeneration: params.graphGeneration,
      gtaoState: params.gtaoState,
      forwardScreenShadowAoChannel:
        params.host.getLastForwardScreenShadowState().config?.ambientOcclusion === true,
    }),
    directionalShadow: buildDirectionalShadowInspection(
      params.world,
      rhiBackend,
      params.graphGeneration,
      params.deviceGeneration,
      params.profile,
      subsystems.pcssActive,
      params.width,
      params.height,
      shadowMeta.spotShadows + shadowMeta.pointShadows,
      params.host.getLastForwardScreenShadowState(),
    ),
    pointShadow: buildCompatPointShadowInspection(shadowMeta.pointShadows),
    shadowRaster: buildShadowRasterInspection(
      params.world,
      params.staticShadowBudgetBytes,
      hostStats.objectCount,
      hostStats.shadowCacheHits,
      params.profile,
      params.staticShadowInvalidationReason,
    ),
    capsuleShadow: params.host.inspectCapsuleShadow(),
    ...(includesInspection(params.inspectOpts, 'renderScene')
      ? {
          renderScene: buildRenderSceneInspection(
            params.host,
            params.frameId,
            params.deviceGeneration,
            params.graphGeneration,
            params.frameRetention,
            params.world,
            params.assets,
            shadowMeta.directionalCascades,
            params.sceneExtras,
            params.lastRequestedLane,
          ),
        }
      : {}),
    temporal: buildCompatTemporalInspection(
      antialias,
      params.frameId,
      params.deviceGeneration,
      params.width,
      params.height,
      params.temporalSnapshot,
      params.targetRegistry.getTemporalResourceBytes(),
      rasterTemporalUpscaler,
    ),
    temporalTarget: buildCompatTemporalTargetInspection(antialias, params.width, params.height),
    dynamicResolution: buildCompatDynamicResolutionInspection(
      temporalState,
      params.width,
      params.height,
      params.temporalSnapshot,
    ),
    motionBlur: buildCompatMotionBlurInspection(temporalState),
    recovery: buildCompatRecoveryInspection(
      params.state,
      params.deviceGeneration,
      params.staleLossEvents ?? 0,
    ),
    ...buildCompatDeviceMemoryInspection(params.host),
    // Counts of the last frame whose statistics were read back; asking keeps them coming.
    lodOcclusion: Object.freeze({
      lodHistogram: params.host.ecsSource.lastLodStats.histogram,
      culledCount: occlusionStatistics?.culled ?? 0,
      visibleCount: hostStats.objectCount - (occlusionStatistics?.culled ?? 0),
    }),
    dynamicGeometry: params.dynamicGeometryInspection,
    deformation: params.host.ecsSource.deformation.inspect(),
    skinning: params.host.ecsSource.skinning.inspect(),
    textureGeneration: params.textureGeneration.inspect(params.world),
    ssrDependencies,
    ssr: buildSsrCompatInspection({
      world: params.world,
      profile: params.profile,
      requested: worldHasActiveSsr(params.world),
      admitted: ssrAdmitted,
      passNames: perFramePassNames,
      graph,
    }),
    meshMaterialBindings: Object.freeze([]),
    recoveryEvidence: buildRecoveryEvidenceCompatInspection({
      state: params.state,
      frameId: params.frameId,
      deviceGeneration: params.deviceGeneration,
      graphGeneration: params.graphGeneration,
      graph,
      meshResidencyEpoch: hostStats.meshCount,
    }),
    environment: buildEnvironmentInspection(
      params.world,
      params.profile,
      params.host.getAtmosphereAerialQuality?.(),
    ),
    reflectionProbes: buildReflectionProbesInspection({
      frameId: params.frameId,
      deviceGeneration: params.deviceGeneration,
      graphGeneration: params.graphGeneration,
      width: params.width,
      height: params.height,
      ssrIdentity: params.ssrIdentity,
      captureReflectionFallbackReadback: params.captureReflectionFallbackReadback,
      reflectionStatus: params.host.getReflectionStatus(),
    }),
    kernelHost: {
      ecsSync: params.host.ecsSource.lastSyncStats,
      graph,
    },
  } as unknown as RenderInspection;
}

function hasPositiveDirectionalRadiance(dl: {
  readonly intensity: number;
  readonly color: ArrayLike<number>;
}): boolean {
  return (
    dl.intensity > 0 && ((dl.color[0] ?? 0) > 0 || (dl.color[1] ?? 0) > 0 || (dl.color[2] ?? 0) > 0)
  );
}

function isActiveContactShadowLength(
  contactShadowLength: number,
  profile: { readonly contactShadows?: boolean | undefined },
): boolean {
  return (
    Number.isFinite(contactShadowLength) &&
    contactShadowLength > 0 &&
    profile.contactShadows !== false
  );
}
