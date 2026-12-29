import W_material_standard_lobes_base_build_fragment_uv_setup from '../pipeline-assets/material/standard/lobes/base-build-fragment-uv-setup.wgsl?raw';
import W_material_standard_lobes_base_eval from '../pipeline-assets/material/standard/lobes/base-eval.wgsl?raw';
import W_material_standard_lobes_base_parallax from '../pipeline-assets/material/standard/lobes/base-parallax.wgsl?raw';
import W_material_standard_lobes_base_tangent from '../pipeline-assets/material/standard/lobes/base-tangent.wgsl?raw';
import W_material_standard_lobes_base_world_pos from '../pipeline-assets/material/standard/lobes/base-world-pos.wgsl?raw';
import W_material_standard_lobes_build_per_light_direct_evaluation from '../pipeline-assets/material/standard/lobes/build-per-light-direct-evaluation.wgsl?raw';
import W_material_standard_lobes_build_vertex_displacement_block from '../pipeline-assets/material/standard/lobes/build-vertex-displacement-block.wgsl?raw';
import W_material_standard_lobes_built from '../pipeline-assets/material/standard/lobes/built.wgsl?raw';
import W_material_standard_lobes_bump_block from '../pipeline-assets/material/standard/lobes/bump-block.wgsl?raw';
import W_material_standard_lobes_cc_normal_block_clearcoat from '../pipeline-assets/material/standard/lobes/cc-normal-block-clearcoat.wgsl?raw';
import W_material_standard_lobes_cc_normal_block_sheen from '../pipeline-assets/material/standard/lobes/cc-normal-block-sheen.wgsl?raw';
import W_material_standard_lobes_clearcoat from '../pipeline-assets/material/standard/lobes/clearcoat.wgsl?raw';
import W_material_standard_lobes_compact_standard_material_lobes from '../pipeline-assets/material/standard/lobes/compact-standard-material-lobes.wgsl?raw';
import W_material_standard_lobes_default_helper from '../pipeline-assets/material/standard/lobes/default-helper.wgsl?raw';
import W_material_standard_lobes_extra_bits from '../pipeline-assets/material/standard/lobes/extra-bits.wgsl?raw';
import W_material_standard_lobes_far_expr from '../pipeline-assets/material/standard/lobes/far-expr.wgsl?raw';
import W_material_standard_lobes_foliage_diffuse_transmission from '../pipeline-assets/material/standard/lobes/foliage-diffuse-transmission.wgsl?raw';
import W_material_standard_lobes_gbuffer_temporal_assign from '../pipeline-assets/material/standard/lobes/gbuffer-temporal-assign.wgsl?raw';
import W_material_standard_lobes_has_subsurface_anisotropy from '../pipeline-assets/material/standard/lobes/has-subsurface-anisotropy.wgsl?raw';
import W_material_standard_lobes_has_subsurface_build_per_light_direct_evaluation from '../pipeline-assets/material/standard/lobes/has-subsurface-build-per-light-direct-evaluation.wgsl?raw';
import W_material_standard_lobes_has_subsurface_sheen from '../pipeline-assets/material/standard/lobes/has-subsurface-sheen.wgsl?raw';
import W_material_standard_lobes_hlobes from '../pipeline-assets/material/standard/lobes/hlobes.wgsl?raw';
import W_material_standard_lobes_ident from '../pipeline-assets/material/standard/lobes/ident.wgsl?raw';
import W_material_standard_lobes_pack_rgba8_unorm_u32 from '../pipeline-assets/material/standard/lobes/pack-rgba8-unorm-u32.wgsl?raw';
import W_material_standard_lobes_plan from '../pipeline-assets/material/standard/lobes/plan.wgsl?raw';
import W_material_standard_lobes_rgba_mode from '../pipeline-assets/material/standard/lobes/rgba-mode.wgsl?raw';
import W_material_standard_lobes_sample_expr from '../pipeline-assets/material/standard/lobes/sample-expr.wgsl?raw';
import W_material_standard_lobes_shadow_lit_alpha_clip from '../pipeline-assets/material/standard/lobes/shadow-lit-alpha-clip.wgsl?raw';
import W_material_standard_lobes_shadow_lit_world_pos from '../pipeline-assets/material/standard/lobes/shadow-lit-world-pos.wgsl?raw';
import W_material_standard_lobes_sheen from '../pipeline-assets/material/standard/lobes/sheen.wgsl?raw';
import W_material_standard_lobes_smp_ident_build_group1_declarations from '../pipeline-assets/material/standard/lobes/smp-ident-build-group1-declarations.wgsl?raw';
import W_material_standard_lobes_smp_ident_build_vertex_displacement_block from '../pipeline-assets/material/standard/lobes/smp-ident-build-vertex-displacement-block.wgsl?raw';
import W_material_standard_lobes_subsurface_build_shared_compact_gbuffer_assign from '../pipeline-assets/material/standard/lobes/subsurface-build-shared-compact-gbuffer-assign.wgsl?raw';
import W_material_standard_lobes_subsurface_transmission from '../pipeline-assets/material/standard/lobes/subsurface-transmission.wgsl?raw';
import W_material_standard_lobes_surf_in from '../pipeline-assets/material/standard/lobes/surf-in.wgsl?raw';
import W_material_standard_lobes_tri_block_parallax from '../pipeline-assets/material/standard/lobes/tri-block-parallax.wgsl?raw';
import W_material_standard_lobes_tri_block_world_pos from '../pipeline-assets/material/standard/lobes/tri-block-world-pos.wgsl?raw';
import W_material_standard_lobes_triplanar_eval_tier1_slot_uv from '../pipeline-assets/material/standard/lobes/triplanar-eval-tier1-slot-uv.wgsl?raw';
import W_material_standard_lobes_triplanar_sample_triplanar_biased from '../pipeline-assets/material/standard/lobes/triplanar-sample-triplanar-biased.wgsl?raw';
import W_material_standard_lobes_uniform from '../pipeline-assets/material/standard/lobes/uniform.wgsl?raw';
import { forwardViewTemplate } from './templates.js';

export const STANDARD_MATERIAL_LOBES_WGSL_ASSETS = {
  'material/standard/lobes/base-build-fragment-uv-setup':
    W_material_standard_lobes_base_build_fragment_uv_setup,
  'material/standard/lobes/base-eval': W_material_standard_lobes_base_eval,
  'material/standard/lobes/base-parallax': W_material_standard_lobes_base_parallax,
  'material/standard/lobes/base-tangent': W_material_standard_lobes_base_tangent,
  'material/standard/lobes/base-world-pos': W_material_standard_lobes_base_world_pos,
  'material/standard/lobes/build-per-light-direct-evaluation':
    W_material_standard_lobes_build_per_light_direct_evaluation,
  'material/standard/lobes/build-vertex-displacement-block':
    W_material_standard_lobes_build_vertex_displacement_block,
  'material/standard/lobes/built': W_material_standard_lobes_built,
  'material/standard/lobes/bump-block': W_material_standard_lobes_bump_block,
  'material/standard/lobes/cc-normal-block-clearcoat':
    W_material_standard_lobes_cc_normal_block_clearcoat,
  'material/standard/lobes/cc-normal-block-sheen': W_material_standard_lobes_cc_normal_block_sheen,
  'material/standard/lobes/clearcoat': W_material_standard_lobes_clearcoat,
  'material/standard/lobes/compact-standard-material-lobes':
    W_material_standard_lobes_compact_standard_material_lobes,
  'material/standard/lobes/default-helper': W_material_standard_lobes_default_helper,
  'material/standard/lobes/extra-bits': W_material_standard_lobes_extra_bits,
  'material/standard/lobes/far-expr': W_material_standard_lobes_far_expr,
  'material/standard/lobes/foliage-diffuse-transmission':
    W_material_standard_lobes_foliage_diffuse_transmission,
  'material/standard/lobes/gbuffer-temporal-assign':
    W_material_standard_lobes_gbuffer_temporal_assign,
  'material/standard/lobes/has-subsurface-anisotropy':
    W_material_standard_lobes_has_subsurface_anisotropy,
  'material/standard/lobes/has-subsurface-build-per-light-direct-evaluation':
    W_material_standard_lobes_has_subsurface_build_per_light_direct_evaluation,
  'material/standard/lobes/has-subsurface-sheen': W_material_standard_lobes_has_subsurface_sheen,
  'material/standard/lobes/hlobes': W_material_standard_lobes_hlobes,
  'material/standard/lobes/ident': W_material_standard_lobes_ident,
  'material/standard/lobes/pack-rgba8-unorm-u32': W_material_standard_lobes_pack_rgba8_unorm_u32,
  'material/standard/lobes/plan': W_material_standard_lobes_plan,
  'material/standard/lobes/rgba-mode': W_material_standard_lobes_rgba_mode,
  'material/standard/lobes/sample-expr': W_material_standard_lobes_sample_expr,
  'material/standard/lobes/shadow-lit-alpha-clip': forwardViewTemplate(
    W_material_standard_lobes_shadow_lit_alpha_clip,
  ),
  'material/standard/lobes/shadow-lit-world-pos': W_material_standard_lobes_shadow_lit_world_pos,
  'material/standard/lobes/sheen': W_material_standard_lobes_sheen,
  'material/standard/lobes/smp-ident-build-group1-declarations':
    W_material_standard_lobes_smp_ident_build_group1_declarations,
  'material/standard/lobes/smp-ident-build-vertex-displacement-block':
    W_material_standard_lobes_smp_ident_build_vertex_displacement_block,
  'material/standard/lobes/subsurface-build-shared-compact-gbuffer-assign':
    W_material_standard_lobes_subsurface_build_shared_compact_gbuffer_assign,
  'material/standard/lobes/subsurface-transmission':
    W_material_standard_lobes_subsurface_transmission,
  'material/standard/lobes/surf-in': W_material_standard_lobes_surf_in,
  'material/standard/lobes/tri-block-parallax': W_material_standard_lobes_tri_block_parallax,
  'material/standard/lobes/tri-block-world-pos': W_material_standard_lobes_tri_block_world_pos,
  'material/standard/lobes/triplanar-eval-tier1-slot-uv':
    W_material_standard_lobes_triplanar_eval_tier1_slot_uv,
  'material/standard/lobes/triplanar-sample-triplanar-biased':
    W_material_standard_lobes_triplanar_sample_triplanar_biased,
  'material/standard/lobes/uniform': W_material_standard_lobes_uniform,
} as const;
