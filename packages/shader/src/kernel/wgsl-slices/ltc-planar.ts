import W_lighting_ltc_planar_cascade_layer from '../pipeline-assets/lighting/ltc-planar/cascade-layer.wgsl?raw';
import W_lighting_ltc_planar_cascade_receiver from '../pipeline-assets/lighting/ltc-planar/cascade-receiver.wgsl?raw';
import W_lighting_ltc_planar_cascaded_directional from '../pipeline-assets/lighting/ltc-planar/cascaded-directional.wgsl?raw';
import W_lighting_ltc_planar_dir_sample_body_compare_texture_sample_compare_level from '../pipeline-assets/lighting/ltc-planar/dir-sample-body-compare-texture-sample-compare-level.wgsl?raw';
import W_lighting_ltc_planar_dir_sample_body_lighting_channels_match from '../pipeline-assets/lighting/ltc-planar/dir-sample-body-lighting-channels-match.wgsl?raw';
import W_lighting_ltc_planar_dir_sample_compare from '../pipeline-assets/lighting/ltc-planar/dir-sample-compare.wgsl?raw';
import W_lighting_ltc_planar_dynamic_gi_translucency_gi from '../pipeline-assets/lighting/ltc-planar/dynamic-gi-translucency-gi.wgsl?raw';
import W_lighting_ltc_planar_dynamic_gi_translucency_gi_disabled from '../pipeline-assets/lighting/ltc-planar/dynamic-gi-translucency-gi-disabled.wgsl?raw';
import W_lighting_ltc_planar_dynamic_gi_translucency_rc_refl from '../pipeline-assets/lighting/ltc-planar/dynamic-gi-translucency-rc-refl.wgsl?raw';
import W_lighting_ltc_planar_fb_calc_receiver_plane_gradient from '../pipeline-assets/lighting/ltc-planar/fb-calc-receiver-plane-gradient.wgsl?raw';
import W_lighting_ltc_planar_fb_cascade_multi from '../pipeline-assets/lighting/ltc-planar/fb-cascade-multi.wgsl?raw';
import W_lighting_ltc_planar_fb_dir_cascade from '../pipeline-assets/lighting/ltc-planar/fb-dir-cascade.wgsl?raw';
import W_lighting_ltc_planar_fb_dir_filter from '../pipeline-assets/lighting/ltc-planar/fb-dir-filter.wgsl?raw';
import W_lighting_ltc_planar_fb_dir_pcss from '../pipeline-assets/lighting/ltc-planar/fb-dir-pcss.wgsl?raw';
import W_lighting_ltc_planar_ltc_core from '../pipeline-assets/lighting/ltc-planar/ltc-core.wgsl?raw';
import W_lighting_ltc_planar_mobile_pcf3 from '../pipeline-assets/lighting/ltc-planar/mobile-pcf3.wgsl?raw';
import W_lighting_ltc_planar_point_shadow_sample_point_shadow_pcf from '../pipeline-assets/lighting/ltc-planar/point-shadow-sample-point-shadow-pcf.wgsl?raw';
import W_lighting_ltc_planar_point_shadow_sample_shadow_cube_vogel from '../pipeline-assets/lighting/ltc-planar/point-shadow-sample-shadow-cube-vogel.wgsl?raw';
import W_lighting_ltc_planar_pvt_expr from '../pipeline-assets/lighting/ltc-planar/pvt-expr.wgsl?raw';
import W_lighting_ltc_planar_raw_csm_helpers from '../pipeline-assets/lighting/ltc-planar/raw-csm-helpers.wgsl?raw';
import W_lighting_ltc_planar_receiver_plane_gradient from '../pipeline-assets/lighting/ltc-planar/receiver-plane-gradient.wgsl?raw';
import W_lighting_ltc_planar_reverse_z_linear_depth from '../pipeline-assets/lighting/ltc-planar/reverse-z-linear-depth.wgsl?raw';
import W_lighting_ltc_planar_sample_helper_eval_rect_area_ltc_diffuse from '../pipeline-assets/lighting/ltc-planar/sample-helper-eval-rect-area-ltc-diffuse.wgsl?raw';
import W_lighting_ltc_planar_sample_helper_ltc from '../pipeline-assets/lighting/ltc-planar/sample-helper-ltc.wgsl?raw';
import W_lighting_ltc_planar_sample_helper_sample_ltc_lut_2d from '../pipeline-assets/lighting/ltc-planar/sample-helper-sample-ltc-lut-2d.wgsl?raw';
import W_lighting_ltc_planar_sample_material_biased from '../pipeline-assets/lighting/ltc-planar/sample-material-biased.wgsl?raw';
import W_lighting_ltc_planar_shadow_manual_compare_2_d_array from '../pipeline-assets/lighting/ltc-planar/shadow-manual-compare-2-d-array.wgsl?raw';
import { forwardViewTemplate } from './templates.js';

export const LTC_PLANAR_WGSL_ASSETS = {
  'lighting/ltc-planar/cascade-layer': W_lighting_ltc_planar_cascade_layer,
  'lighting/ltc-planar/cascade-receiver': W_lighting_ltc_planar_cascade_receiver,
  'lighting/ltc-planar/cascaded-directional': W_lighting_ltc_planar_cascaded_directional,
  'lighting/ltc-planar/dir-sample-body-compare-texture-sample-compare-level':
    W_lighting_ltc_planar_dir_sample_body_compare_texture_sample_compare_level,
  'lighting/ltc-planar/dir-sample-body-lighting-channels-match':
    W_lighting_ltc_planar_dir_sample_body_lighting_channels_match,
  'lighting/ltc-planar/dir-sample-compare': W_lighting_ltc_planar_dir_sample_compare,
  'lighting/ltc-planar/fb-calc-receiver-plane-gradient':
    W_lighting_ltc_planar_fb_calc_receiver_plane_gradient,
  'lighting/ltc-planar/fb-cascade-multi': W_lighting_ltc_planar_fb_cascade_multi,
  'lighting/ltc-planar/fb-dir-cascade': W_lighting_ltc_planar_fb_dir_cascade,
  'lighting/ltc-planar/fb-dir-filter': W_lighting_ltc_planar_fb_dir_filter,
  'lighting/ltc-planar/fb-dir-pcss': W_lighting_ltc_planar_fb_dir_pcss,
  'lighting/ltc-planar/ltc-core': W_lighting_ltc_planar_ltc_core,
  'lighting/ltc-planar/dynamic-gi-translucency-gi':
    W_lighting_ltc_planar_dynamic_gi_translucency_gi,
  'lighting/ltc-planar/dynamic-gi-translucency-gi-disabled':
    W_lighting_ltc_planar_dynamic_gi_translucency_gi_disabled,
  'lighting/ltc-planar/dynamic-gi-translucency-rc-refl':
    W_lighting_ltc_planar_dynamic_gi_translucency_rc_refl,
  'lighting/ltc-planar/mobile-pcf3': W_lighting_ltc_planar_mobile_pcf3,
  'lighting/ltc-planar/point-shadow-sample-point-shadow-pcf':
    W_lighting_ltc_planar_point_shadow_sample_point_shadow_pcf,
  'lighting/ltc-planar/point-shadow-sample-shadow-cube-vogel':
    W_lighting_ltc_planar_point_shadow_sample_shadow_cube_vogel,
  'lighting/ltc-planar/pvt-expr': forwardViewTemplate(W_lighting_ltc_planar_pvt_expr),
  'lighting/ltc-planar/raw-csm-helpers': W_lighting_ltc_planar_raw_csm_helpers,
  'lighting/ltc-planar/receiver-plane-gradient': W_lighting_ltc_planar_receiver_plane_gradient,
  'lighting/ltc-planar/reverse-z-linear-depth': W_lighting_ltc_planar_reverse_z_linear_depth,
  'lighting/ltc-planar/sample-helper-eval-rect-area-ltc-diffuse':
    W_lighting_ltc_planar_sample_helper_eval_rect_area_ltc_diffuse,
  'lighting/ltc-planar/sample-helper-ltc': W_lighting_ltc_planar_sample_helper_ltc,
  'lighting/ltc-planar/sample-helper-sample-ltc-lut-2d':
    W_lighting_ltc_planar_sample_helper_sample_ltc_lut_2d,
  'lighting/ltc-planar/sample-material-biased': W_lighting_ltc_planar_sample_material_biased,
  'lighting/ltc-planar/shadow-manual-compare-2-d-array':
    W_lighting_ltc_planar_shadow_manual_compare_2_d_array,
} as const;
