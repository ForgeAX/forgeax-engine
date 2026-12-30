import W_material_oit_accumulate_helpers from '../pipeline-assets/material/oit/accumulate-helpers.wgsl?raw';
import W_material_oit_base_build_oit4_bgl_vertex from '../pipeline-assets/material/oit/base-build-oit4-bgl-vertex.wgsl?raw';
import W_material_oit_base_tangent from '../pipeline-assets/material/oit/base-tangent.wgsl?raw';
import W_material_oit_dispatch_helper from '../pipeline-assets/material/oit/dispatch-helper.wgsl?raw';
import W_material_oit_dynamic_gi_eval_fs_oit from '../pipeline-assets/material/oit/dynamic-gi-eval-fs-oit.wgsl?raw';
import W_material_oit_dynamic_gi_eval_subsurface from '../pipeline-assets/material/oit/dynamic-gi-eval-subsurface.wgsl?raw';
import W_material_oit_fs_oit from '../pipeline-assets/material/oit/fs-oit.wgsl?raw';
import W_material_oit_ltc_eval from '../pipeline-assets/material/oit/ltc-eval.wgsl?raw';
import W_material_oit_planar_eval from '../pipeline-assets/material/oit/planar-eval.wgsl?raw';
import W_material_oit_skin from '../pipeline-assets/material/oit/skin.wgsl?raw';
import W_material_oit_uniform_oit_shared_structs from '../pipeline-assets/material/oit/uniform-oit-shared-structs.wgsl?raw';

export const OIT_WGSL_ASSETS = {
  'material/oit/accumulate-helpers': W_material_oit_accumulate_helpers,
  'material/oit/base-build-oit4-bgl-vertex': W_material_oit_base_build_oit4_bgl_vertex,
  'material/oit/base-tangent': W_material_oit_base_tangent,
  'material/oit/dispatch-helper': W_material_oit_dispatch_helper,
  'material/oit/fs-oit': W_material_oit_fs_oit,
  'material/oit/ltc-eval': W_material_oit_ltc_eval,
  'material/oit/dynamic-gi-eval-fs-oit': W_material_oit_dynamic_gi_eval_fs_oit,
  'material/oit/dynamic-gi-eval-subsurface': W_material_oit_dynamic_gi_eval_subsurface,
  'material/oit/planar-eval': W_material_oit_planar_eval,
  'material/oit/skin': W_material_oit_skin,
  'material/oit/uniform-oit-shared-structs': W_material_oit_uniform_oit_shared_structs,
} as const;
