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
import { ATMOSPHERE_REQUIRED_SAMPLED_TEXTURES } from '../environment/capability';
import { EXTENDED_LIGHTING_REQUIRED_SAMPLED_TEXTURES } from '../prepare/extended-lighting/resources';
import type { MaterialSnapshot } from '../render-system-extract';
import { CUSTOM_DATA_ATTACHMENT_BYTES, DEFERRED_ATTACHMENT_BYTES } from '../standard-attachments';
import { standardTransmissionValue } from '../transmission/projection';

const STANDARD_PBR_REQUIRED_SAMPLED_TEXTURES = 21;

// The Standard transmission fragment ABI needs 21 sampled textures across its
// material, IBL, clustered-light, and SSAO bindings. Ordinary Standard draws
// omit both transmission maps and the backdrop and remain valid on the WebGPU minimum of
// 16. The extended-lighting topology reserves 24, so a device descriptor must
// request that larger limit when the adapter can provide it; adapter limits are
// not automatically inherited by requestDevice().
export { STANDARD_PBR_REQUIRED_SAMPLED_TEXTURES };

export function transmissionBackdropAvailable(limit: number | undefined): boolean {
  return limit === undefined || limit >= STANDARD_PBR_REQUIRED_SAMPLED_TEXTURES;
}

/**
 * How one Standard transmission material fits the sampled-texture budget.
 * `dedicated` uses the full layout. In `shared`, transmission and thickness
 * reuse the metallic and roughness pairs of the 16-texture layout. The backdrop
 * is a View resource. `exceeded` lists the maps that already occupy those pairs.
 */
export type StandardTransmissionSlotAdmission =
  | { readonly kind: 'dedicated' }
  | { readonly kind: 'shared' }
  | {
      readonly kind: 'exceeded';
      readonly conflicts: readonly StandardSharedTransmissionHost[];
    };

/**
 * Admit a Standard transmission material against the sampled-texture budget.
 * The canonical boot schema reserves transmission fields even for base-only
 * materials, so presence comes from authored data. `undefined` means the draw
 * requests no transmission; below the dedicated budget the material either
 * shares the split scalar-map pairs or is `exceeded` and renders without it.
 */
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

/**
 * Parallax reads its fragment height through the metallic pair. Below the
 * dedicated budget, shared transmission takes that pair over and parallax
 * evaluates as plain normal mapping (`normal-mapping`); geometry stays at the
 * base mesh either way. `undefined` means the draw is not in parallax mode.
 */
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

/**
 * The complete Standard physical root can declare all optional texture slots.
 * Its material group therefore needs two more sampled-texture entries than the
 * extended-lighting topology alone. Request this ceiling when the adapter can
 * provide it; lower-capability devices remain fail-closed at material
 * pipeline admission instead of receiving an invalid WebGPU layout.
 */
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
const DEFAULT_MAX_BUFFER_SIZE = 268435456;

/** An adapter value above the spec default, or undefined when nothing is gained. */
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
  if (visibleSurface) requiredFeatures.push('primitive-index');
  const maxBufferSize = raisedLimit(limits?.maxBufferSize, DEFAULT_MAX_BUFFER_SIZE);
  const maxStorageBufferBindingSize = raisedLimit(
    Math.min(limits?.maxStorageBufferBindingSize ?? 0, maxBufferSize ?? DEFAULT_MAX_BUFFER_SIZE),
    DEFAULT_MAX_STORAGE_BUFFER_BINDING_SIZE,
  );
  const maxStorageBuffersPerShaderStage = raisedLimit(
    limits?.maxStorageBuffersPerShaderStage,
    DEFAULT_MAX_STORAGE_BUFFERS_PER_SHADER_STAGE,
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
