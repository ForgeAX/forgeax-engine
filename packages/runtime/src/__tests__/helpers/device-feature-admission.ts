import {
  STANDARD_PARALLAX_DISPLACEMENT_BIT,
  type StandardSharedTransmissionHost,
  standardMaskHasBit,
  standardSharedTransmissionConflicts,
} from '@forgeax/engine-shader';
import {
  RAY_QUERY_FEATURE,
  type RhiFeatures,
  type RhiLimits,
} from '@forgeax/engine-types/internal/rhi';

const ATMOSPHERE_REQUIRED_SAMPLED_TEXTURES = 24;
const EXTENDED_LIGHTING_REQUIRED_SAMPLED_TEXTURES = 23;

import type { MaterialSnapshot } from '../../publication/render-scene-types';

const DEFERRED_ATTACHMENT_BYTES = {
  surface: 36,
  temporal: 44,
  visibleSurface: 52,
  visibleSurfaceTemporal: 60,
} as const;
const CUSTOM_DATA_ATTACHMENT_BYTES = {
  surface: 40,
  temporal: 48,
  visibleSurface: 56,
  visibleSurfaceTemporal: 64,
} as const;
const standardTransmissionValue = (m: {
  readonly paramSnapshot?: Readonly<Record<string, unknown>> | undefined;
}): number | undefined =>
  typeof m.paramSnapshot?.transmission === 'number' && m.paramSnapshot.transmission > 0
    ? m.paramSnapshot.transmission
    : undefined;
const STANDARD_PBR_REQUIRED_SAMPLED_TEXTURES = 21;

export { STANDARD_PBR_REQUIRED_SAMPLED_TEXTURES };
export function transmissionBackdropAvailable(limit: number | undefined): boolean {
  return limit === undefined || limit >= STANDARD_PBR_REQUIRED_SAMPLED_TEXTURES;
}
export type StandardTransmissionSlotAdmission =
  | { readonly kind: 'dedicated' }
  | { readonly kind: 'shared' }
  | {
      readonly kind: 'exceeded';
      readonly conflicts: readonly StandardSharedTransmissionHost[];
    };
export function standardTransmissionAdmission(
  material: Pick<
    MaterialSnapshot,
    'materialShaderId' | 'surfaceModel' | 'paramSnapshot' | 'standardTextureMask'
  >,
  sampledTextureLimit: number | undefined,
): StandardTransmissionSlotAdmission | undefined {
  if (standardTransmissionValue(material) === undefined) return undefined;
  if (transmissionBackdropAvailable(sampledTextureLimit)) return { kind: 'dedicated' };
  const conflicts = standardSharedTransmissionConflicts(material.standardTextureMask ?? 0);
  return conflicts.length === 0 ? { kind: 'shared' } : { kind: 'exceeded', conflicts };
}
export function standardParallaxAdmission(
  material: Pick<
    MaterialSnapshot,
    'materialShaderId' | 'surfaceModel' | 'paramSnapshot' | 'standardTextureMask'
  >,
  sampledTextureLimit: number | undefined,
): 'parallax' | 'normal-mapping' | undefined {
  if (!standardMaskHasBit(material.standardTextureMask ?? 0, STANDARD_PARALLAX_DISPLACEMENT_BIT))
    return undefined;
  return standardTransmissionAdmission(material, sampledTextureLimit)?.kind === 'shared'
    ? 'normal-mapping'
    : 'parallax';
}
export const STANDARD_PHYSICAL_REQUIRED_SAMPLED_TEXTURES = 30;
export interface DeviceFeatureAdmission {
  readonly requiredFeatures: GPUFeatureName[];
  readonly requiredLimits?: {
    readonly maxSampledTexturesPerShaderStage?: number;
    readonly maxColorAttachmentBytesPerSample?: number;
    readonly maxComputeWorkgroupStorageSize?: number;
    readonly maxStorageBufferBindingSize?: number;
    readonly maxStorageBuffersPerShaderStage?: number;
    readonly maxBufferSize?: number;
  };
}
const DEFAULT_MAX_STORAGE_BUFFER_BINDING_SIZE = 134217728;
const DEFAULT_MAX_STORAGE_BUFFERS_PER_SHADER_STAGE = 8;
const DEFAULT_MAX_STORAGE_TEXTURES_PER_SHADER_STAGE = 4;
const DEFAULT_MAX_BUFFER_SIZE = 268435456;
function raisedLimit(value: number | undefined, defaultValue: number): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value > defaultValue
    ? value
    : undefined;
}
const OPTIONAL_ADAPTER_FEATURES: readonly GPUFeatureName[] = [
  'depth32float-stencil8',
  'texture-compression-bc',
  'texture-compression-etc2',
  'texture-compression-astc',
  'indirect-first-instance',
  'timestamp-query',
  'float32-filterable',
  'float32-blendable',
  'rg11b10ufloat-renderable',
  RAY_QUERY_FEATURE as GPUFeatureName,
];
const SAMPLED_TEXTURE_TIERS: readonly number[] = [
  ATMOSPHERE_REQUIRED_SAMPLED_TEXTURES,
  STANDARD_PHYSICAL_REQUIRED_SAMPLED_TEXTURES,
  EXTENDED_LIGHTING_REQUIRED_SAMPLED_TEXTURES,
  STANDARD_PBR_REQUIRED_SAMPLED_TEXTURES,
];
type AdapterFeatureProbe = {
  readonly features: RhiFeatures;
  readonly limits?: Partial<RhiLimits> | undefined;
};
export function deriveDeviceFeatureAdmission(adapter: AdapterFeatureProbe): DeviceFeatureAdmission {
  const requiredFeatures: GPUFeatureName[] = OPTIONAL_ADAPTER_FEATURES.filter((feature) =>
    adapter.features.has(feature),
  );
  const limits = adapter.limits;
  const colorAttachmentBytes = limits?.maxColorAttachmentBytesPerSample ?? 0;
  const visibleSurface =
    adapter.features.has('primitive-index') &&
    (limits?.maxColorAttachments ?? 0) >= 7 &&
    colorAttachmentBytes >= DEFERRED_ATTACHMENT_BYTES.visibleSurface;
  const visibilityBufferPrimitiveIndex =
    adapter.features.has('primitive-index') &&
    (limits?.maxStorageTexturesPerShaderStage ?? 0) >= 5 &&
    (limits?.maxColorAttachments ?? 0) >= 2 &&
    colorAttachmentBytes >= 12;
  if (visibleSurface || visibilityBufferPrimitiveIndex) requiredFeatures.push('primitive-index');
  const maxBufferSize = raisedLimit(limits?.maxBufferSize, DEFAULT_MAX_BUFFER_SIZE);
  const maxStorageBufferBindingSize = raisedLimit(
    Math.min(limits?.maxStorageBufferBindingSize ?? 0, maxBufferSize ?? DEFAULT_MAX_BUFFER_SIZE),
    DEFAULT_MAX_STORAGE_BUFFER_BINDING_SIZE,
  );
  const maxStorageBuffersPerShaderStage = raisedLimit(
    limits?.maxStorageBuffersPerShaderStage,
    DEFAULT_MAX_STORAGE_BUFFERS_PER_SHADER_STAGE,
  );
  const maxStorageTexturesPerShaderStage = raisedLimit(
    limits?.maxStorageTexturesPerShaderStage,
    DEFAULT_MAX_STORAGE_TEXTURES_PER_SHADER_STAGE,
  );
  const maxSampledTexturesPerShaderStage = SAMPLED_TEXTURE_TIERS.find(
    (tier) => (limits?.maxSampledTexturesPerShaderStage ?? 0) >= tier,
  );
  const maxColorAttachmentBytesPerSample = visibleSurface
    ? Math.min(colorAttachmentBytes, CUSTOM_DATA_ATTACHMENT_BYTES.visibleSurfaceTemporal)
    : colorAttachmentBytes >= DEFERRED_ATTACHMENT_BYTES.surface
      ? Math.min(colorAttachmentBytes, CUSTOM_DATA_ATTACHMENT_BYTES.temporal)
      : undefined;
  const limitEntries = Object.entries({
    maxSampledTexturesPerShaderStage,
    maxColorAttachmentBytesPerSample,
    maxBufferSize,
    maxStorageBufferBindingSize,
    maxStorageBuffersPerShaderStage,
    maxStorageTexturesPerShaderStage,
  }).filter(([, value]) => value !== undefined);
  return limitEntries.length === 0
    ? { requiredFeatures }
    : { requiredFeatures, requiredLimits: Object.fromEntries(limitEntries) };
}
export function deviceOptionsForAdapter(
  adapter: AdapterFeatureProbe,
): DeviceFeatureAdmission | undefined {
  const admission = deriveDeviceFeatureAdmission(adapter);
  return admission.requiredFeatures.length === 0 && admission.requiredLimits === undefined
    ? undefined
    : admission;
}
