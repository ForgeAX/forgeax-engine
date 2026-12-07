// Volumetric fog inspection, LKG recovery projection, committed pass snapshot,
// SSR spatial inspection, and recovery-evidence helpers for KernelCompatRenderer.

import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import type { World } from '@forgeax/engine-ecs';
import { Camera, type RenderProfile, VolumetricFog } from '@forgeax/engine-render';

export interface CompatGraphSummary {
  readonly passes: readonly unknown[];
  readonly resources: readonly unknown[];
}

const VOLUME_LOGICAL_DEPTH_DEFAULT = 64;
const VOLUME_FROXEL_XY_PACKING = 2;
const VOLUME_FROXEL_Z_PACKING = 4;
const VOLUME_FROXEL_BYTES_PER_TEXEL = 4;
const VOLUME_RESOLVED_XY_PACKING = 4;
const VOLUME_RESOLVED_BYTES_PER_PIXEL = 8;
const VOLUME_HISTORY_SLOT_COUNT = 2;
const VOLUME_PARAMETER_BLOCK_COUNT = 1 + 11;
const VOLUME_PARAMETER_VEC4_COUNT = 9;
const VOLUME_PARAMETER_VEC4_BYTES = 4 * Float32Array.BYTES_PER_ELEMENT;
const VOLUME_SINGLE_BUFFER_BYTES =
  VOLUME_PARAMETER_BLOCK_COUNT * VOLUME_PARAMETER_VEC4_COUNT * VOLUME_PARAMETER_VEC4_BYTES;

const VOLUME_COMPAT_PASS_SEQUENCE: readonly string[] = Object.freeze([
  'volume-inject',
  'volume-integrate',
  'volume-temporal',
  'volume-composite',
]);

export interface CompatVolumeResourceFacts {
  readonly sampleCount: number;
  readonly resolvedPixelCount: number;
  readonly currentBytes: number;
  readonly historyBytes: number;
  readonly scratchBytes: number;
  readonly bufferBytes: number;
  readonly totalBytes: number;
}

export interface CompatVolumetricFogInspection {
  readonly status: 'off' | 'available' | 'degraded';
  readonly ownerCount: number;
  readonly resourceStage?: 'accepted' | 'lkg' | undefined;
  readonly generation?: number | undefined;
  readonly lkgGeneration?: number | undefined;
  readonly candidateGeneration?: number | undefined;
  readonly candidateFailure?: 'submit-failed' | 'encode-failed' | undefined;
  readonly passCount: number;
  readonly sampleCount: number;
  readonly memoryBytes: number;
  readonly resourceFacts?: CompatVolumeResourceFacts | undefined;
}

export interface KernelCompatVolumetricTracker {
  needsColdPreparation(
    world: World | undefined,
    fallbackAssets: AssetRegistry,
    deviceGeneration: number,
  ): boolean;
  onDrawSucceeded(
    world: World,
    fallbackAssets: AssetRegistry,
    width: number,
    height: number,
    deviceGeneration: number,
  ): void;
  onDrawFailed(deviceGeneration: number, failure: 'submit-failed' | 'encode-failed'): void;
  inspect(): CompatVolumetricFogInspection;
  reset(): void;
}

const OFF_VOLUMETRIC_INSPECTION: CompatVolumetricFogInspection = Object.freeze({
  status: 'off',
  ownerCount: 0,
  passCount: 0,
  sampleCount: 0,
  memoryBytes: 0,
});

function readDensityDepth(
  world: World,
  fallbackAssets: AssetRegistry,
  densityHandle: number,
): number {
  if (!(densityHandle > 0)) return VOLUME_LOGICAL_DEPTH_DEFAULT;
  const registry = (world as World & { readonly assets?: AssetRegistry }).assets ?? fallbackAssets;
  const readRes = registry.read(densityHandle as never);
  if (!readRes.ok || readRes.value === null || typeof readRes.value !== 'object') {
    return VOLUME_LOGICAL_DEPTH_DEFAULT;
  }
  const shape = (
    readRes.value as {
      readonly shape?: {
        readonly viewDimension?: unknown;
        readonly extent?: { readonly depth?: number };
      };
    }
  ).shape;
  const depth = shape?.viewDimension === '3d' ? shape.extent?.depth : undefined;
  return typeof depth === 'number' && Number.isFinite(depth) && depth > 0
    ? Math.trunc(depth)
    : VOLUME_LOGICAL_DEPTH_DEFAULT;
}

function collectWorldVolumeOwners(
  world: World,
  fallbackAssets: AssetRegistry,
): { readonly ownerCount: number; readonly logicalDepth: number } {
  const q = world.query({ read: [VolumetricFog] });
  if (!q.ok) return { ownerCount: 0, logicalDepth: VOLUME_LOGICAL_DEPTH_DEFAULT };
  let ownerCount = 0;
  let logicalDepth = VOLUME_LOGICAL_DEPTH_DEFAULT;
  q.value.forEach((row) => {
    const fog = row.get(VolumetricFog);
    if (ownerCount === 0) {
      logicalDepth = readDensityDepth(world, fallbackAssets, Number(fog.density ?? 0));
    }
    ownerCount += 1;
  });
  return { ownerCount, logicalDepth };
}

function computeVolumeResourceFacts(
  width: number,
  height: number,
  logicalDepth: number,
  bufferSlots: number,
): CompatVolumeResourceFacts {
  const froxelWidth = Math.ceil(Math.max(1, width) / VOLUME_FROXEL_XY_PACKING);
  const froxelHeight = Math.ceil(Math.max(1, height) / VOLUME_FROXEL_XY_PACKING);
  const froxelDepth = Math.ceil(Math.max(1, logicalDepth) / VOLUME_FROXEL_Z_PACKING);
  const sampleCount = froxelWidth * froxelHeight * froxelDepth * VOLUME_FROXEL_Z_PACKING;
  const resolvedPixelCount =
    Math.ceil(Math.max(1, width) / VOLUME_RESOLVED_XY_PACKING) *
    Math.ceil(Math.max(1, height) / VOLUME_RESOLVED_XY_PACKING);
  const scratchBytes = froxelWidth * froxelHeight * froxelDepth * VOLUME_FROXEL_BYTES_PER_TEXEL;
  const currentBytes = resolvedPixelCount * VOLUME_RESOLVED_BYTES_PER_PIXEL;
  const historyBytes = currentBytes * VOLUME_HISTORY_SLOT_COUNT;
  const bufferBytes = VOLUME_SINGLE_BUFFER_BYTES * bufferSlots;
  return Object.freeze({
    sampleCount,
    resolvedPixelCount,
    currentBytes,
    historyBytes,
    scratchBytes,
    bufferBytes,
    totalBytes: currentBytes + historyBytes + scratchBytes + bufferBytes,
  });
}

export function createKernelCompatVolumetricTracker(): KernelCompatVolumetricTracker {
  let lkg: CompatVolumetricFogInspection | undefined;
  let current: CompatVolumetricFogInspection = OFF_VOLUMETRIC_INSPECTION;
  let bufferSlots = 1;
  let preparedGeneration: number | undefined;

  return {
    needsColdPreparation(world, fallbackAssets, deviceGeneration) {
      if (world === undefined || preparedGeneration === deviceGeneration) return false;
      const { ownerCount } = collectWorldVolumeOwners(world, fallbackAssets);
      if (ownerCount === 0) return false;
      preparedGeneration = deviceGeneration;
      return true;
    },
    onDrawSucceeded(world, fallbackAssets, width, height, deviceGeneration) {
      const { ownerCount, logicalDepth } = collectWorldVolumeOwners(world, fallbackAssets);
      if (ownerCount === 0) {
        lkg = undefined;
        bufferSlots = 1;
        current = OFF_VOLUMETRIC_INSPECTION;
        return;
      }
      if (current.status === 'degraded') {
        bufferSlots = 2;
      }
      const facts = computeVolumeResourceFacts(width, height, logicalDepth, bufferSlots);
      const accepted: CompatVolumetricFogInspection = Object.freeze({
        status: 'available',
        ownerCount,
        resourceStage: 'accepted',
        generation: deviceGeneration,
        passCount: 4,
        sampleCount: facts.sampleCount,
        memoryBytes: facts.totalBytes,
        resourceFacts: facts,
        candidateFailure: undefined,
      });
      lkg = accepted;
      current = accepted;
    },
    onDrawFailed(deviceGeneration, failure) {
      if (lkg === undefined) return;
      current = Object.freeze({
        ...lkg,
        status: 'degraded',
        resourceStage: 'lkg',
        generation: lkg.generation ?? deviceGeneration,
        lkgGeneration: lkg.generation ?? deviceGeneration,
        candidateGeneration: deviceGeneration,
        candidateFailure: failure,
      });
    },
    inspect() {
      return current;
    },
    reset() {
      lkg = undefined;
      bufferSlots = 1;
      preparedGeneration = undefined;
      current = OFF_VOLUMETRIC_INSPECTION;
    },
  };
}

function appendUniquePassNames(out: string[], names: readonly string[]): void {
  for (const name of names) {
    if (!out.includes(name)) out.push(name);
  }
}

export function buildCommittedCompatPassNames(
  basePasses: readonly string[],
  postFlags: { readonly hasVolumetricFog: boolean; readonly hasDof: boolean },
): readonly string[] {
  const out: string[] = [];
  const injectExtras = (): void => {
    if (postFlags.hasVolumetricFog) appendUniquePassNames(out, VOLUME_COMPAT_PASS_SEQUENCE);
    if (postFlags.hasDof) appendUniquePassNames(out, ['dof-composite']);
  };
  for (const pass of basePasses) {
    if (pass === 'standard-tonemap' || pass === 'standard-grade' || pass === 'volume-composite') {
      injectExtras();
    }
    if (!out.includes(pass)) out.push(pass);
  }
  injectExtras();
  return Object.freeze(out);
}

export function buildSsrCompatInspection(params: {
  readonly world: World | undefined;
  readonly profile: RenderProfile;
  readonly admitted: boolean;
  readonly passNames: readonly string[];
}) {
  let viewRange = 0;
  if (params.world !== undefined) {
    const cq = params.world.query({ read: [Camera] });
    if (cq.ok) {
      let found = false;
      cq.value.forEach((row) => {
        if (found) return;
        found = true;
        const cam = row.get(Camera);
        if (Number.isFinite(cam.far) && Number.isFinite(cam.near)) {
          viewRange = Math.max(0, cam.far - cam.near);
        }
      });
    }
  }
  const lane =
    params.profile.renderPath === 'deferred' ? ('deferred' as const) : ('forward' as const);
  const passRoster = params.passNames.filter((name) => /^(ssr-|hzb-(seed|reduce-))/.test(name));
  return Object.freeze({
    status: params.admitted ? ('admitted' as const) : ('not-requested' as const),
    lane,
    viewRange,
    passRoster: Object.freeze(passRoster),
    fallbackSource: 'skylight' as const,
    work: Object.freeze({
      attachmentCount: 0,
      passCount: passRoster.length,
      bindingCount: 0,
      resourceCount: 0,
      historyCount: 0 as const,
      temporalDemand: 0 as const,
    }),
  });
}

export function buildRecoveryEvidenceCompatInspection(params: {
  readonly state: 'alive' | 'device-lost' | 'recovering' | 'disposed';
  readonly frameId: number;
  readonly deviceGeneration: number;
  readonly graphGeneration: number;
  readonly graph: CompatGraphSummary | undefined;
}) {
  const ready = params.state === 'alive' && params.graph !== undefined;
  const lastGeneration = params.frameId > 0 ? params.deviceGeneration : undefined;
  return Object.freeze({
    producerRoots: Object.freeze([] as readonly unknown[]),
    graph: Object.freeze({
      ready,
      generation: ready ? params.graphGeneration : 0,
      passCount: ready ? (params.graph?.passes.length ?? 0) : 0,
      resourceCount: ready ? (params.graph?.resources.length ?? 0) : 0,
    }),
    residency: Object.freeze({ meshResidencyEpoch: 0 }),
    submissions: Object.freeze({
      count: params.frameId,
      lastGeneration,
    }),
    receipts: Object.freeze({
      count: params.frameId,
      lastGeneration,
    }),
  });
}
