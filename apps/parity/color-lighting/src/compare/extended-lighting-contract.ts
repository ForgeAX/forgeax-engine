import type { Buffer, RhiDevice, Sampler, Texture } from '@forgeax/engine-rhi';

export const EXTENDED_LIGHTING_TOPOLOGY = 'extendedLighting' as const;
export const IES_SLICE_CAPACITY = 32;
export const EXTENDED_LIGHTING_REQUIRED_SAMPLED_TEXTURES = 27;

export interface ResourceRef<T> {
  readonly kind: string;
  readonly owner: string;
  readonly generation: number;
  readonly value: T;
  isCurrent(scope: DeviceScope): boolean;
  isStale(scope: DeviceScope): boolean;
}

export class DeviceScope {
  readonly generation: number;
  readonly owner: string;

  private constructor(generation: number, owner: string) {
    this.generation = generation;
    this.owner = owner;
  }

  static create(generation: number, owner: string): DeviceScope {
    return new DeviceScope(generation, owner);
  }

  ref<T>(kind: string, value: T): ResourceRef<T> {
    const owner = this.owner;
    const generation = this.generation;
    const ref: ResourceRef<T> = {
      kind,
      owner,
      generation,
      value,
      isCurrent: (scope) => scope.accepts(ref),
      isStale: (scope) => !scope.accepts(ref),
    };
    return ref;
  }

  accepts(ref: ResourceRef<unknown>): boolean {
    return ref.owner === this.owner && ref.generation === this.generation;
  }
}

export interface ExtendedLightingCapabilityResult {
  readonly admitted: boolean;
  readonly topology: typeof EXTENDED_LIGHTING_TOPOLOGY;
  readonly reason: string | undefined;
}

export interface ExtendedLightingResourceCandidate {
  readonly topology: typeof EXTENDED_LIGHTING_TOPOLOGY;
  readonly generation: number;
  readonly scope: DeviceScope;
  readonly iesSliceCount: number;
  readonly cookieSliceCount: number;
  readonly cookieMatrices: number;
  readonly sampler: Sampler;
  readonly iesTexture: Texture | undefined;
  readonly cookieTexture: Texture | undefined;
  readonly cookieMatrixBuffer: Buffer | undefined;
  readonly descriptorBytes: number;
  readonly uploadCount: number;
}

export function deriveExtendedLightingCapability(
  device: {
    readonly caps: Pick<RhiDevice['caps'], 'storageBuffer' | 'rgba16floatRenderable' | 'samplerAliasing'>;
    readonly limits: Readonly<Record<string, number | undefined>>;
  },
): ExtendedLightingCapabilityResult {
  const maxSampledTextures = device.limits.maxSampledTexturesPerShaderStage;
  if (
    maxSampledTextures === undefined ||
    maxSampledTextures < EXTENDED_LIGHTING_REQUIRED_SAMPLED_TEXTURES
  ) {
    return {
      admitted: false,
      topology: EXTENDED_LIGHTING_TOPOLOGY,
      reason: `maxSampledTexturesPerShaderStage ${maxSampledTextures ?? 0} < ${EXTENDED_LIGHTING_REQUIRED_SAMPLED_TEXTURES}`,
    };
  }
  const maxLayers = device.limits.maxTextureArrayLayers ?? 0;
  if (maxLayers < IES_SLICE_CAPACITY) {
    return {
      admitted: false,
      topology: EXTENDED_LIGHTING_TOPOLOGY,
      reason: `maxTextureArrayLayers ${maxLayers} < ${IES_SLICE_CAPACITY}`,
    };
  }
  const maxUniformBuffers = device.limits.maxUniformBuffersPerShaderStage ?? 0;
  if (maxUniformBuffers < 1) {
    return {
      admitted: false,
      topology: EXTENDED_LIGHTING_TOPOLOGY,
      reason: `maxUniformBuffersPerShaderStage ${maxUniformBuffers} < 1`,
    };
  }
  if (
    !device.caps.storageBuffer ||
    !device.caps.rgba16floatRenderable ||
    !device.caps.samplerAliasing
  ) {
    return {
      admitted: false,
      topology: EXTENDED_LIGHTING_TOPOLOGY,
      reason: 'required storage-buffer, rgba16float, or sampler capability is unavailable',
    };
  }
  return { admitted: true, topology: EXTENDED_LIGHTING_TOPOLOGY, reason: undefined };
}

export interface LtcResourcePlanInput {
  readonly scope: DeviceScope;
  readonly ltcAvailable: boolean;
  readonly residentGeneration?: number;
}

export interface LtcResourcePlan {
  readonly topology: typeof EXTENDED_LIGHTING_TOPOLOGY;
  readonly generation: number;
  readonly rectAdmission: 'admitted' | 'omitted';
  readonly tableCount: number;
  readonly uploadCount: number;
}

export function deriveLtcResourcePlan(input: LtcResourcePlanInput): LtcResourcePlan {
  const admitted = input.ltcAvailable;
  return {
    topology: EXTENDED_LIGHTING_TOPOLOGY,
    generation: input.scope.generation,
    rectAdmission: admitted ? 'admitted' : 'omitted',
    tableCount: admitted ? 2 : 0,
    uploadCount: admitted && input.residentGeneration !== input.scope.generation ? 2 : 0,
  };
}

export interface LightResourceFailureLike {
  readonly code: string;
  readonly detail: {
    readonly entity: unknown;
    readonly feature: string;
    readonly generation: number;
  };
}

export interface ExtendedLightingState {
  readonly enabled: boolean;
  readonly generation: number;
  readonly status: 'empty' | 'candidate' | 'accepted';
  readonly candidate: ExtendedLightingResourceCandidate | undefined;
  readonly accepted: ExtendedLightingResourceCandidate | undefined;
  readonly lastKnownGood: ExtendedLightingResourceCandidate | undefined;
  readonly resourceCount: number;
  readonly descriptorBytes: number;
  readonly uploadCount: number;
  readonly passCount: number;
  readonly bindGroupCount: number;
  readonly failure: LightResourceFailureLike | undefined;
  readonly failureKeys: readonly string[];
}

export function createExtendedLightingState(generation: number): ExtendedLightingState {
  return {
    enabled: false,
    generation,
    status: 'empty',
    candidate: undefined,
    accepted: undefined,
    lastKnownGood: undefined,
    resourceCount: 0,
    descriptorBytes: 0,
    uploadCount: 0,
    passCount: 0,
    bindGroupCount: 0,
    failure: undefined,
    failureKeys: [],
  };
}

export function promoteExtendedLightingCandidate(
  state: ExtendedLightingState,
  candidate: ExtendedLightingResourceCandidate | undefined,
): ExtendedLightingState {
  if (candidate === undefined) return state;
  return {
    ...state,
    enabled: true,
    generation: candidate.generation,
    status: 'accepted',
    candidate: undefined,
    accepted: candidate,
    lastKnownGood: candidate,
    resourceCount: 4,
    descriptorBytes: candidate.descriptorBytes,
    uploadCount: candidate.uploadCount,
  };
}

export function recordExtendedLightingFailure(
  state: ExtendedLightingState,
  failure: LightResourceFailureLike,
): ExtendedLightingState {
  const key = `${String(failure.detail.entity)}:${failure.detail.feature}:${failure.detail.generation}`;
  if (state.failureKeys.includes(key)) return state;
  return { ...state, failure, failureKeys: [...state.failureKeys, key] };
}

export function projectExtendedLightingInspection(state: ExtendedLightingState) {
  const identity = (candidate: ExtendedLightingResourceCandidate | undefined) =>
    candidate === undefined ? undefined : `${candidate.topology}:generation-${candidate.generation}`;
  return Object.freeze({
    generation: state.generation,
    candidate: identity(state.candidate),
    accepted: identity(state.accepted),
    lastKnownGood: identity(state.lastKnownGood),
    failure: state.failure?.code,
    failureKeys: [...state.failureKeys],
    resourceCount: state.resourceCount,
    uploadBytes: state.descriptorBytes,
  });
}
