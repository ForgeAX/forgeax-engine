import { STANDARD_GBUFFER_WGSL } from '../../embedded-wgsl.js';
import { composeWgslModules, withoutImportPath } from '../../wgsl-slice-helpers.js';
import { KERNEL_WGSL_IBL_ENERGY_COMP } from '../shared-pbr-wgsl.js';
import { BAKED_FIELD_WGSL_ASSETS } from '../wgsl-slices/baked-field.js';

// --- Baked Field ---
export type BakedFieldGBufferMode = 'float' | 'packed-full' | 'packed-compact';
const BAKED_FIELD_STANDARD_GBUFFER = withoutImportPath(STANDARD_GBUFFER_WGSL);
const WGSL_BAKED_VIEW_STRUCT = BAKED_FIELD_WGSL_ASSETS['lighting/baked-field/baked-view-struct'];
const WGSL_BAKED_FIELD_SAMPLER = BAKED_FIELD_WGSL_ASSETS['lighting/baked-field/sampler'];

function bakedFieldModeDefines(mode: BakedFieldGBufferMode): Record<string, boolean> {
  return {
    BAKED_FIELD_GBUFFER_FLOAT: mode === 'float',
    BAKED_FIELD_GBUFFER_PACKED_FULL: mode === 'packed-full',
    BAKED_FIELD_GBUFFER_PACKED_COMPACT: mode === 'packed-compact',
  };
}

export function buildBakedFieldGatherWgsl(mode: BakedFieldGBufferMode): string {
  return composeWgslModules(
    [
      WGSL_BAKED_VIEW_STRUCT,
      WGSL_BAKED_FIELD_SAMPLER,
      mode !== 'float' && BAKED_FIELD_STANDARD_GBUFFER,
      BAKED_FIELD_WGSL_ASSETS['lighting/baked-field/build-normal-decl'],
      BAKED_FIELD_WGSL_ASSETS['lighting/baked-field/decode-normal'],
    ],
    { defines: bakedFieldModeDefines(mode) },
  );
}

export function buildBakedFieldUpsampleWgsl(mode: BakedFieldGBufferMode): string {
  return composeWgslModules(
    [
      WGSL_BAKED_VIEW_STRUCT,
      WGSL_BAKED_FIELD_SAMPLER,
      mode !== 'float' && BAKED_FIELD_STANDARD_GBUFFER,
      BAKED_FIELD_WGSL_ASSETS['lighting/baked-field/build-normal-decl'],
      BAKED_FIELD_WGSL_ASSETS['lighting/baked-field/decode-source-normal'],
    ],
    { defines: bakedFieldModeDefines(mode) },
  );
}

export function buildBakedFieldCompositeWgsl(mode: BakedFieldGBufferMode): string {
  const gbufBindings =
    mode === 'float'
      ? BAKED_FIELD_WGSL_ASSETS['lighting/baked-field/gbuf-bindings']
      : BAKED_FIELD_WGSL_ASSETS['lighting/baked-field/gbuf-bindings-packed'];
  return composeWgslModules(
    [
      WGSL_BAKED_VIEW_STRUCT,
      mode !== 'float' && BAKED_FIELD_STANDARD_GBUFFER,
      gbufBindings,
      KERNEL_WGSL_IBL_ENERGY_COMP,
      BAKED_FIELD_WGSL_ASSETS['lighting/baked-field/decode-surface'],
    ],
    { defines: bakedFieldModeDefines(mode) },
  );
}
