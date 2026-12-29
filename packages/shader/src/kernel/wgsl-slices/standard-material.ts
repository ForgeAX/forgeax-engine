import W_material_standard_actual from '../pipeline-assets/material/standard/actual.wgsl?raw';
import W_material_standard_build_compact_vs_out_struct from '../pipeline-assets/material/standard/build-compact-vs-out-struct.wgsl?raw';
import W_material_standard_build_forward_indirect_and_finish from '../pipeline-assets/material/standard/build-forward-indirect-and-finish.wgsl?raw';
import W_material_standard_build_vs_out_and_uv_unpack from '../pipeline-assets/material/standard/build-vs-out-and-uv-unpack.wgsl?raw';
import W_material_standard_clearcoat from '../pipeline-assets/material/standard/clearcoat.wgsl?raw';
import W_material_standard_env_lookup_clearcoat from '../pipeline-assets/material/standard/env-lookup-clearcoat.wgsl?raw';
import W_material_standard_env_lookup_planar_refl from '../pipeline-assets/material/standard/env-lookup-planar-refl.wgsl?raw';
import W_material_standard_eval_compressed_skin_matrix from '../pipeline-assets/material/standard/eval-compressed-skin-matrix.wgsl?raw';
import W_material_standard_expected from '../pipeline-assets/material/standard/expected.wgsl?raw';
import W_material_standard_extra_uv_input_block from '../pipeline-assets/material/standard/extra-uv-input-block.wgsl?raw';
import W_material_standard_extra_uv_inputs from '../pipeline-assets/material/standard/extra-uv-inputs.wgsl?raw';
import W_material_standard_extra_uv_struct_build_vs_out_and_uv_unpack from '../pipeline-assets/material/standard/extra-uv-struct-build-vs-out-and-uv-unpack.wgsl?raw';
import W_material_standard_extra_uv_struct_standard_material from '../pipeline-assets/material/standard/extra-uv-struct-standard-material.wgsl?raw';
import W_material_standard_extra_uvs_build_compact_vs_out_struct from '../pipeline-assets/material/standard/extra-uvs-build-compact-vs-out-struct.wgsl?raw';
import W_material_standard_extra_uvs_velocity from '../pipeline-assets/material/standard/extra-uvs-velocity.wgsl?raw';
import W_material_standard_finish_hook from '../pipeline-assets/material/standard/finish-hook.wgsl?raw';
import W_material_standard_forward_directional from '../pipeline-assets/material/standard/forward-directional.wgsl?raw';
import W_material_standard_forward_local from '../pipeline-assets/material/standard/forward-local.wgsl?raw';
import W_material_standard_forward_radiance from '../pipeline-assets/material/standard/forward-radiance.wgsl?raw';
import W_material_standard_frame_time_expr from '../pipeline-assets/material/standard/frame-time-expr.wgsl?raw';
import W_material_standard_fx_tpl_10 from '../pipeline-assets/material/standard/fx-tpl-10.wgsl?raw';
import W_material_standard_fx_tpl_11 from '../pipeline-assets/material/standard/fx-tpl-11.wgsl?raw';
import W_material_standard_indirect from '../pipeline-assets/material/standard/indirect.wgsl?raw';
import W_material_standard_is_filter_transmission from '../pipeline-assets/material/standard/is-filter-transmission.wgsl?raw';
import W_material_standard_is_filter_world_pos from '../pipeline-assets/material/standard/is-filter-world-pos.wgsl?raw';
import W_material_standard_lit_hdr from '../pipeline-assets/material/standard/lit-hdr.wgsl?raw';
import W_material_standard_loc_build_compact_vs_out_struct from '../pipeline-assets/material/standard/loc-build-compact-vs-out-struct.wgsl?raw';
import W_material_standard_loc_world_pos from '../pipeline-assets/material/standard/loc-world-pos.wgsl?raw';
import W_material_standard_normal_tangent_inputs_build_vertex_frame_decode_and from '../pipeline-assets/material/standard/normal-tangent-inputs-build-vertex-frame-decode-and.wgsl?raw';
import W_material_standard_normal_tangent_inputs_float from '../pipeline-assets/material/standard/normal-tangent-inputs-float.wgsl?raw';
import W_material_standard_normal_tangent_inputs_key_tangent_frame32 from '../pipeline-assets/material/standard/normal-tangent-inputs-key-tangent-frame32.wgsl?raw';
import W_material_standard_opaque_fog_expr from '../pipeline-assets/material/standard/opaque-fog-expr.wgsl?raw';
import W_material_standard_per_light from '../pipeline-assets/material/standard/per-light.wgsl?raw';
import W_material_standard_reconstruct_world_bitangent from '../pipeline-assets/material/standard/reconstruct-world-bitangent.wgsl?raw';
import W_material_standard_shadow_clip from '../pipeline-assets/material/standard/shadow-clip.wgsl?raw';
import W_material_standard_shadow_clip_and_alpha from '../pipeline-assets/material/standard/shadow-clip-and-alpha.wgsl?raw';
import W_material_standard_skin_inputs_u32 from '../pipeline-assets/material/standard/skin-inputs-u32.wgsl?raw';
import W_material_standard_skin_matrix_u32 from '../pipeline-assets/material/standard/skin-matrix-u32.wgsl?raw';
import W_material_standard_ssao_ssr_block from '../pipeline-assets/material/standard/ssao-ssr-block.wgsl?raw';
import W_material_standard_ssr_helper from '../pipeline-assets/material/standard/ssr-helper.wgsl?raw';
import W_material_standard_tangent_build_vertex_frame_decode_and_uv_init from '../pipeline-assets/material/standard/tangent-build-vertex-frame-decode-and-uv-init.wgsl?raw';
import W_material_standard_tangent_standard_material from '../pipeline-assets/material/standard/tangent-standard-material.wgsl?raw';
import W_material_standard_tier1 from '../pipeline-assets/material/standard/tier1.wgsl?raw';
import W_material_standard_transmission from '../pipeline-assets/material/standard/transmission.wgsl?raw';
import W_material_standard_unfogged_opaque from '../pipeline-assets/material/standard/unfogged-opaque.wgsl?raw';
import W_material_standard_unpack_vs_uvs from '../pipeline-assets/material/standard/unpack-vs-uvs.wgsl?raw';
import W_material_standard_vs_out_local_pos from '../pipeline-assets/material/standard/vs-out-local-pos.wgsl?raw';
import W_material_standard_world_pos from '../pipeline-assets/material/standard/world-pos.wgsl?raw';
import { forwardViewTemplate } from './templates.js';

export const STANDARD_MATERIAL_WGSL_ASSETS = {
  'material/standard/actual': W_material_standard_actual,
  'material/standard/build-compact-vs-out-struct': W_material_standard_build_compact_vs_out_struct,
  'material/standard/build-forward-indirect-and-finish':
    W_material_standard_build_forward_indirect_and_finish,
  'material/standard/build-vs-out-and-uv-unpack': W_material_standard_build_vs_out_and_uv_unpack,
  'material/standard/clearcoat': W_material_standard_clearcoat,
  'material/standard/env-lookup-clearcoat': W_material_standard_env_lookup_clearcoat,
  'material/standard/env-lookup-planar-refl': forwardViewTemplate(
    W_material_standard_env_lookup_planar_refl,
  ),
  'material/standard/eval-compressed-skin-matrix': W_material_standard_eval_compressed_skin_matrix,
  'material/standard/expected': W_material_standard_expected,
  'material/standard/extra-uv-input-block': W_material_standard_extra_uv_input_block,
  'material/standard/extra-uv-inputs': W_material_standard_extra_uv_inputs,
  'material/standard/extra-uv-struct-build-vs-out-and-uv-unpack':
    W_material_standard_extra_uv_struct_build_vs_out_and_uv_unpack,
  'material/standard/extra-uv-struct-standard-material':
    W_material_standard_extra_uv_struct_standard_material,
  'material/standard/extra-uvs-build-compact-vs-out-struct':
    W_material_standard_extra_uvs_build_compact_vs_out_struct,
  'material/standard/extra-uvs-velocity': W_material_standard_extra_uvs_velocity,
  'material/standard/finish-hook': W_material_standard_finish_hook,
  'material/standard/forward-directional': forwardViewTemplate(
    W_material_standard_forward_directional,
  ),
  'material/standard/forward-local': W_material_standard_forward_local,
  'material/standard/forward-radiance': W_material_standard_forward_radiance,
  'material/standard/frame-time-expr': W_material_standard_frame_time_expr,
  'material/standard/fx-tpl-10': W_material_standard_fx_tpl_10,
  'material/standard/fx-tpl-11': W_material_standard_fx_tpl_11,
  'material/standard/indirect': W_material_standard_indirect,
  'material/standard/is-filter-transmission': W_material_standard_is_filter_transmission,
  'material/standard/is-filter-world-pos': W_material_standard_is_filter_world_pos,
  'material/standard/lit-hdr': W_material_standard_lit_hdr,
  'material/standard/loc-build-compact-vs-out-struct':
    W_material_standard_loc_build_compact_vs_out_struct,
  'material/standard/loc-world-pos': W_material_standard_loc_world_pos,
  'material/standard/normal-tangent-inputs-build-vertex-frame-decode-and':
    W_material_standard_normal_tangent_inputs_build_vertex_frame_decode_and,
  'material/standard/normal-tangent-inputs-float': W_material_standard_normal_tangent_inputs_float,
  'material/standard/normal-tangent-inputs-key-tangent-frame32':
    W_material_standard_normal_tangent_inputs_key_tangent_frame32,
  'material/standard/opaque-fog-expr': forwardViewTemplate(W_material_standard_opaque_fog_expr),
  'material/standard/per-light': W_material_standard_per_light,
  'material/standard/reconstruct-world-bitangent': W_material_standard_reconstruct_world_bitangent,
  'material/standard/shadow-clip': W_material_standard_shadow_clip,
  'material/standard/shadow-clip-and-alpha': W_material_standard_shadow_clip_and_alpha,
  'material/standard/skin-inputs-u32': W_material_standard_skin_inputs_u32,
  'material/standard/skin-matrix-u32': W_material_standard_skin_matrix_u32,
  'material/standard/ssao-ssr-block': forwardViewTemplate(W_material_standard_ssao_ssr_block),
  'material/standard/ssr-helper': W_material_standard_ssr_helper,
  'material/standard/tangent-build-vertex-frame-decode-and-uv-init':
    W_material_standard_tangent_build_vertex_frame_decode_and_uv_init,
  'material/standard/tangent-standard-material': W_material_standard_tangent_standard_material,
  'material/standard/tier1': W_material_standard_tier1,
  'material/standard/transmission': W_material_standard_transmission,
  'material/standard/unfogged-opaque': W_material_standard_unfogged_opaque,
  'material/standard/unpack-vs-uvs': W_material_standard_unpack_vs_uvs,
  'material/standard/vs-out-local-pos': W_material_standard_vs_out_local_pos,
  'material/standard/world-pos': W_material_standard_world_pos,
} as const;
