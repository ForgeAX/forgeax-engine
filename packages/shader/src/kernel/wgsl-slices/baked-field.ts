import W_lighting_baked_field_baked_view_struct from '../pipeline-assets/lighting/baked-field/baked-view-struct.wgsl?raw';
import W_lighting_baked_field_build_normal_decl from '../pipeline-assets/lighting/baked-field/build-normal-decl.wgsl?raw';
import W_lighting_baked_field_decode_normal from '../pipeline-assets/lighting/baked-field/decode-normal.wgsl?raw';
import W_lighting_baked_field_decode_source_normal from '../pipeline-assets/lighting/baked-field/decode-source-normal.wgsl?raw';
import W_lighting_baked_field_decode_surface from '../pipeline-assets/lighting/baked-field/decode-surface.wgsl?raw';
import W_lighting_baked_field_gbuf_bindings from '../pipeline-assets/lighting/baked-field/gbuf-bindings.wgsl?raw';
import W_lighting_baked_field_gbuf_bindings_packed from '../pipeline-assets/lighting/baked-field/gbuf-bindings-packed.wgsl?raw';
import W_lighting_baked_field_sampler from '../pipeline-assets/lighting/baked-field/sampler.wgsl?raw';

export const BAKED_FIELD_WGSL_ASSETS = {
  'lighting/baked-field/baked-view-struct': W_lighting_baked_field_baked_view_struct,
  'lighting/baked-field/build-normal-decl': W_lighting_baked_field_build_normal_decl,
  'lighting/baked-field/decode-normal': W_lighting_baked_field_decode_normal,
  'lighting/baked-field/decode-source-normal': W_lighting_baked_field_decode_source_normal,
  'lighting/baked-field/decode-surface': W_lighting_baked_field_decode_surface,
  'lighting/baked-field/gbuf-bindings': W_lighting_baked_field_gbuf_bindings,
  'lighting/baked-field/gbuf-bindings-packed': W_lighting_baked_field_gbuf_bindings_packed,
  'lighting/baked-field/sampler': W_lighting_baked_field_sampler,
} as const;
