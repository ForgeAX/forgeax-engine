import W_shadows_forward_screen_build_forward_screen_shadow_receiver from '../pipeline-assets/shadows/forward-screen/build-forward-screen-shadow-receiver.wgsl?raw';
import W_shadows_forward_screen_clip_planes_guard from '../pipeline-assets/shadows/forward-screen/clip-planes-guard.wgsl?raw';
import W_shadows_forward_screen_compose from '../pipeline-assets/shadows/forward-screen/compose.wgsl?raw';
import W_shadows_forward_screen_data_basepass_helpers from '../pipeline-assets/shadows/forward-screen/data-basepass-helpers.wgsl?raw';
import W_shadows_forward_screen_extra_field from '../pipeline-assets/shadows/forward-screen/extra-field.wgsl?raw';
import W_shadows_forward_screen_forward_depth_position_only from '../pipeline-assets/shadows/forward-screen/forward-depth-position-only.wgsl?raw';
import W_shadows_forward_screen_fsd_depth_surface_reconstruct from '../pipeline-assets/shadows/forward-screen/fsd-depth-surface-reconstruct.wgsl?raw';
import W_shadows_forward_screen_fsd_fullscreen_triangle from '../pipeline-assets/shadows/forward-screen/fsd-fullscreen-triangle.wgsl?raw';
import W_shadows_forward_screen_mat_expr from '../pipeline-assets/shadows/forward-screen/mat-expr.wgsl?raw';
import W_shadows_forward_screen_projected_screen_shadow_channel from '../pipeline-assets/shadows/forward-screen/projected-screen-shadow-channel.wgsl?raw';
import W_shadows_forward_screen_sphere_proxy_tables from '../pipeline-assets/shadows/forward-screen/sphere-proxy-tables.wgsl?raw';
import W_shadows_forward_screen_vs_deform from '../pipeline-assets/shadows/forward-screen/vs-deform.wgsl?raw';
import W_shadows_forward_screen_vs_scene_index from '../pipeline-assets/shadows/forward-screen/vs-scene-index.wgsl?raw';

export const FORWARD_SCREEN_SHADOW_WGSL_ASSETS = {
  'shadows/forward-screen/build-forward-screen-shadow-receiver':
    W_shadows_forward_screen_build_forward_screen_shadow_receiver,
  'shadows/forward-screen/clip-planes-guard': W_shadows_forward_screen_clip_planes_guard,
  'shadows/forward-screen/compose': W_shadows_forward_screen_compose,
  'shadows/forward-screen/data-basepass-helpers': W_shadows_forward_screen_data_basepass_helpers,
  'shadows/forward-screen/extra-field': W_shadows_forward_screen_extra_field,
  'shadows/forward-screen/forward-depth-position-only':
    W_shadows_forward_screen_forward_depth_position_only,
  'shadows/forward-screen/fsd-depth-surface-reconstruct':
    W_shadows_forward_screen_fsd_depth_surface_reconstruct,
  'shadows/forward-screen/fsd-fullscreen-triangle':
    W_shadows_forward_screen_fsd_fullscreen_triangle,
  'shadows/forward-screen/mat-expr': W_shadows_forward_screen_mat_expr,
  'shadows/forward-screen/projected-screen-shadow-channel':
    W_shadows_forward_screen_projected_screen_shadow_channel,
  'shadows/forward-screen/sphere-proxy-tables': W_shadows_forward_screen_sphere_proxy_tables,
  'shadows/forward-screen/vs-deform': W_shadows_forward_screen_vs_deform,
  'shadows/forward-screen/vs-scene-index': W_shadows_forward_screen_vs_scene_index,
} as const;
