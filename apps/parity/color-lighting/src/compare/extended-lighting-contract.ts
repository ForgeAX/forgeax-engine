import type { Buffer, RhiDevice, Sampler, Texture } from '@forgeax/engine-rhi';
import { R_MIN } from '@forgeax/engine-types';

export const EXTENDED_LIGHTING_TOPOLOGY = 'extendedLighting' as const;
export const IES_SLICE_CAPACITY = 32;
export const EXTENDED_LIGHTING_REQUIRED_SAMPLED_TEXTURES = 27;
export const PROBE_BLEND_RECORD_CAPACITY = 64;

const SH_C0 = 0.28209479177387814;
const SH_C1 = 0.4886025119029199;
const SH_C2 = 1.0925484305920792;
const SH_C20 = 0.31539156525252005;
const SH_C22 = 0.5462742152960396;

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
  device: Pick<RhiDevice, 'caps' | 'limits'>,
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

export interface ProbeBlendContributor {
  readonly identity: string;
  readonly admitted: boolean;
  readonly distance: number;
  readonly radius: number;
  readonly irradiance: readonly number[];
}

export interface ProbeBlendTerm {
  readonly identity: string;
  readonly distance: number;
  readonly radius: number;
  readonly coverage: number;
  readonly q: number;
  readonly scaledQ: number;
  readonly qHat: number;
  readonly alpha: number;
}

export interface ProbeAdmissionReceipt {
  readonly activeIdentities: readonly string[];
  readonly admittedIdentities: readonly string[];
  readonly rejectedIdentities: readonly string[];
  readonly stableOrder: readonly string[];
  readonly capacity: number;
  readonly overflowReason?: 'active-count-exceeds-capacity';
  readonly scaleRadius: number;
  readonly finite: boolean;
}

export interface ProbeAdmissionError {
  readonly code: 'capacity-exceeded' | 'invalid-admitted-prefix';
  readonly activeCount: number;
  readonly capacity: number;
  readonly receipt: ProbeAdmissionReceipt;
}

export interface ProbeAdmissionResult {
  readonly active: readonly ProbeBlendContributor[];
  readonly admitted: readonly ProbeBlendContributor[];
  readonly rejected: readonly ProbeBlendContributor[];
  readonly receipt: ProbeAdmissionReceipt;
  readonly error?: ProbeAdmissionError;
}

export interface ProbeBlendInput {
  readonly normal: readonly [number, number, number];
  readonly skyIrradiance: readonly [number, number, number];
  readonly contributors: readonly ProbeBlendContributor[];
  readonly radiusMinimum?: number;
}

export interface ProbeBlendResult {
  readonly terms: readonly ProbeBlendTerm[];
  readonly rStar: number;
  readonly Q: number;
  readonly C: number;
  readonly S: number;
  readonly SHPreblend: readonly number[];
  readonly skyIrradiance: readonly [number, number, number];
  readonly diffuse: readonly [number, number, number];
  readonly finite: boolean;
  readonly receipt: ProbeAdmissionReceipt;
  readonly scaledQLogOffset: number;
  readonly error?: ProbeAdmissionError;
}

function finiteVector(values: ArrayLike<number>, length: number): boolean {
  if (values.length !== length) return false;
  for (let index = 0; index < values.length; index += 1) {
    if (!Number.isFinite(values[index])) return false;
  }
  return true;
}

function contributorIsActive(probe: ProbeBlendContributor, radiusMinimum: number): boolean {
  return (
    probe.admitted &&
    Number.isFinite(probe.distance) &&
    probe.distance >= 0 &&
    Number.isFinite(probe.radius) &&
    probe.radius >= radiusMinimum &&
    probe.distance < probe.radius &&
    finiteVector(probe.irradiance, 27)
  );
}

function additionError(sum: number, next: number, value: number): number {
  return Math.abs(sum) >= Math.abs(value) ? sum - next + value : value - next + sum;
}

function makeReceipt(
  identities: readonly string[],
  scaleRadius: number,
  finite = true,
): ProbeAdmissionReceipt {
  const overflowed = identities.length > PROBE_BLEND_RECORD_CAPACITY;
  const activeIdentities = Object.freeze(identities);
  const admittedIdentities = overflowed
    ? Object.freeze(activeIdentities.slice(0, PROBE_BLEND_RECORD_CAPACITY))
    : activeIdentities;
  return {
    activeIdentities,
    admittedIdentities,
    rejectedIdentities: overflowed ? activeIdentities.slice(PROBE_BLEND_RECORD_CAPACITY) : [],
    stableOrder: admittedIdentities,
    capacity: PROBE_BLEND_RECORD_CAPACITY,
    ...(overflowed ? { overflowReason: 'active-count-exceeds-capacity' as const } : {}),
    scaleRadius,
    finite,
  };
}

export function admitProbeContributors(
  candidates: readonly ProbeBlendContributor[],
  radiusMinimum = R_MIN,
): ProbeAdmissionResult {
  const active = candidates
    .filter((candidate) => contributorIsActive(candidate, radiusMinimum))
    .sort((left, right) => left.identity.localeCompare(right.identity));
  const overflowed = active.length > PROBE_BLEND_RECORD_CAPACITY;
  const scaleRadius = active.reduce(
    (minimum, candidate) => Math.min(minimum, candidate.radius),
    active[0]?.radius ?? radiusMinimum,
  );
  const receipt = makeReceipt(
    active.map((candidate) => candidate.identity),
    scaleRadius,
  );
  return {
    active,
    admitted: overflowed ? active.slice(0, PROBE_BLEND_RECORD_CAPACITY) : active,
    rejected: overflowed ? active.slice(PROBE_BLEND_RECORD_CAPACITY) : [],
    receipt,
    ...(overflowed
      ? {
          error: {
            code: 'capacity-exceeded' as const,
            activeCount: active.length,
            capacity: PROBE_BLEND_RECORD_CAPACITY,
            receipt,
          },
        }
      : {}),
  };
}

export function scaledProbeWeight(
  distance: number,
  radius: number,
  radiusMinimum = R_MIN,
): { readonly coverage: number; readonly q: number } {
  if (
    !Number.isFinite(distance) ||
    distance < 0 ||
    !Number.isFinite(radius) ||
    radius < radiusMinimum ||
    distance >= radius
  ) {
    return { coverage: 0, q: 0 };
  }
  const ratio = distance / radius;
  const coverage = 1 - ratio * ratio;
  return { coverage, q: coverage / (radius * radius) };
}

function sh9Irradiance(
  coefficients: readonly number[],
  normal: readonly [number, number, number],
): readonly [number, number, number] {
  const [x, y, z] = normal;
  const basis = [
    SH_C0,
    SH_C1 * y,
    SH_C1 * z,
    SH_C1 * x,
    SH_C2 * x * y,
    SH_C2 * y * z,
    SH_C20 * (3 * z * z - 1),
    SH_C2 * x * z,
    SH_C22 * (x * x - y * y),
  ];
  let r = 0;
  let g = 0;
  let b = 0;
  for (let band = 0; band < basis.length; band += 1) {
    const factor = basis[band] ?? 0;
    const offset = band * 3;
    r += (coefficients[offset] ?? 0) * factor;
    g += (coefficients[offset + 1] ?? 0) * factor;
    b += (coefficients[offset + 2] ?? 0) * factor;
  }
  return [r, g, b];
}

function blendShChannels(
  contributors: readonly ProbeBlendContributor[],
  terms: readonly ProbeBlendTerm[],
  C: number,
): { readonly SHPreblend: readonly number[]; readonly finite: boolean } {
  const SHPreblend = new Array<number>(27);
  let finite = true;
  for (let channel = 0; channel < 27; channel += 1) {
    let sum = 0;
    let correction = 0;
    for (let i = 0; i < terms.length; i += 1) {
      const value =
        ((contributors[i] as ProbeBlendContributor).irradiance[channel] ?? 0) *
        (terms[i] as ProbeBlendTerm).alpha;
      const next = sum + value;
      correction += additionError(sum, next, value);
      sum = next;
    }
    const coefficient = (sum + correction) * C;
    SHPreblend[channel] = coefficient;
    finite &&= Number.isFinite(coefficient);
  }
  return { SHPreblend, finite };
}

function invalidBlendResult(radiusMinimum: number): ProbeBlendResult {
  const receipt = makeReceipt([], radiusMinimum);
  return {
    terms: [],
    rStar: radiusMinimum,
    Q: 0,
    C: 0,
    S: 1,
    SHPreblend: new Array<number>(27).fill(0),
    skyIrradiance: [0, 0, 0],
    diffuse: [0, 0, 0],
    finite: false,
    receipt,
    scaledQLogOffset: 0,
    error: {
      code: 'invalid-admitted-prefix',
      activeCount: 0,
      capacity: PROBE_BLEND_RECORD_CAPACITY,
      receipt,
    },
  };
}

export function blendLightProbes(input: ProbeBlendInput): ProbeBlendResult {
  const radiusMinimum = input.radiusMinimum ?? R_MIN;
  const { normal, skyIrradiance: sky, contributors } = input;
  if (
    !finiteVector(normal, 3) ||
    !finiteVector(sky, 3) ||
    contributors.length > PROBE_BLEND_RECORD_CAPACITY ||
    contributors.some((c) => !contributorIsActive(c, radiusMinimum))
  ) {
    return invalidBlendResult(radiusMinimum);
  }
  const rStar = contributors.reduce((m, c) => Math.min(m, c.radius), contributors[0]?.radius ?? radiusMinimum);
  const terms: (ProbeBlendTerm & { alpha: number })[] = [];
  let sum = 0;
  let correction = 0;
  let product = 1;
  for (const c of contributors) {
    const ratio = c.distance / c.radius;
    const coverage = 1 - ratio * ratio;
    const radiusRatio = rStar / c.radius;
    const scaledQ = coverage * radiusRatio * radiusRatio;
    if (!Number.isFinite(scaledQ)) return invalidBlendResult(radiusMinimum);
    const next = sum + scaledQ;
    correction += additionError(sum, next, scaledQ);
    sum = next;
    product *= 1 - coverage;
    terms.push({
      identity: c.identity,
      distance: c.distance,
      radius: c.radius,
      coverage,
      q: coverage / (c.radius * c.radius),
      scaledQ,
      qHat: scaledQ,
      alpha: 0,
    });
  }
  const Q = sum + correction;
  const C = 1 - product;
  const S = 1 - C;
  for (const term of terms) term.alpha = Q > 0 ? term.scaledQ / Q : 0;
  const sh = blendShChannels(contributors, terms, C);
  const finiteScalars = Number.isFinite(Q) && Number.isFinite(C) && Number.isFinite(S) && sh.finite;
  const shIrr = sh9Irradiance(sh.SHPreblend, normal);
  const diffuse: [number, number, number] = [
    Math.max(shIrr[0], 0) + S * sky[0],
    Math.max(shIrr[1], 0) + S * sky[1],
    Math.max(shIrr[2], 0) + S * sky[2],
  ];
  return {
    terms,
    rStar,
    Q,
    C,
    S,
    SHPreblend: sh.SHPreblend,
    receipt: makeReceipt(
      terms.map((t) => t.identity),
      rStar,
      finiteScalars,
    ),
    skyIrradiance: [sky[0], sky[1], sky[2]],
    diffuse,
    finite: finiteScalars && diffuse.every(Number.isFinite),
    scaledQLogOffset: 0,
  };
}
