import W_lighting_deferred_capsule_shadow_call from '../pipeline-assets/lighting/deferred/capsule-shadow-call.wgsl?raw';
import W_lighting_deferred_direct_dfg from '../pipeline-assets/lighting/deferred/direct-dfg.wgsl?raw';
import W_lighting_deferred_directional_csm from '../pipeline-assets/lighting/deferred/directional-csm.wgsl?raw';
import W_lighting_deferred_directional_vsm from '../pipeline-assets/lighting/deferred/directional-vsm.wgsl?raw';
import W_lighting_deferred_final_return_build_deferred_output_signature from '../pipeline-assets/lighting/deferred/final-return-build-deferred-output-signature.wgsl?raw';
import W_lighting_deferred_final_return_deferred_lighting from '../pipeline-assets/lighting/deferred/final-return-deferred-lighting.wgsl?raw';
import W_lighting_deferred_final_return_subsurface from '../pipeline-assets/lighting/deferred/final-return-subsurface.wgsl?raw';
import W_lighting_deferred_final_return_world_pos from '../pipeline-assets/lighting/deferred/final-return-world-pos.wgsl?raw';
import W_lighting_deferred_out_struct_deferred_lighting_refl_out from '../pipeline-assets/lighting/deferred/out-struct-deferred-lighting-refl-out.wgsl?raw';
import W_lighting_deferred_out_struct_deferred_lighting_refl_sss_out from '../pipeline-assets/lighting/deferred/out-struct-deferred-lighting-refl-sss-out.wgsl?raw';
import W_lighting_deferred_out_struct_deferred_lighting_sss_out from '../pipeline-assets/lighting/deferred/out-struct-deferred-lighting-sss-out.wgsl?raw';
import W_lighting_deferred_point_shadow_binding from '../pipeline-assets/lighting/deferred/point-shadow-binding.wgsl?raw';
import W_lighting_deferred_visible_surface_expr from '../pipeline-assets/lighting/deferred/visible-surface-expr.wgsl?raw';
import W_lighting_deferred_world_pos from '../pipeline-assets/lighting/deferred/world-pos.wgsl?raw';

export const DEFERRED_LIGHTING_WGSL_ASSETS = {
  'lighting/deferred/capsule-shadow-call': W_lighting_deferred_capsule_shadow_call,
  'lighting/deferred/direct-dfg': W_lighting_deferred_direct_dfg,
  'lighting/deferred/directional-csm': W_lighting_deferred_directional_csm,
  'lighting/deferred/directional-vsm': W_lighting_deferred_directional_vsm,
  'lighting/deferred/final-return-build-deferred-output-signature':
    W_lighting_deferred_final_return_build_deferred_output_signature,
  'lighting/deferred/final-return-deferred-lighting':
    W_lighting_deferred_final_return_deferred_lighting,
  'lighting/deferred/final-return-subsurface': W_lighting_deferred_final_return_subsurface,
  'lighting/deferred/final-return-world-pos': W_lighting_deferred_final_return_world_pos,
  'lighting/deferred/out-struct-deferred-lighting-refl-out':
    W_lighting_deferred_out_struct_deferred_lighting_refl_out,
  'lighting/deferred/out-struct-deferred-lighting-refl-sss-out':
    W_lighting_deferred_out_struct_deferred_lighting_refl_sss_out,
  'lighting/deferred/out-struct-deferred-lighting-sss-out':
    W_lighting_deferred_out_struct_deferred_lighting_sss_out,
  'lighting/deferred/point-shadow-binding': W_lighting_deferred_point_shadow_binding,
  'lighting/deferred/visible-surface-expr': W_lighting_deferred_visible_surface_expr,
  'lighting/deferred/world-pos': W_lighting_deferred_world_pos,
} as const;
