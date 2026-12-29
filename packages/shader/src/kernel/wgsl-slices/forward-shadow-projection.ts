import W_shadows_forward_screen_forward_contact_shadow from '../pipeline-assets/shadows/forward-screen/forward-contact-shadow.wgsl?raw';
import W_shadows_forward_screen_forward_shadow_projection from '../pipeline-assets/shadows/forward-screen/forward-shadow-projection.wgsl?raw';
import W_shadows_forward_screen_full_filter_expr from '../pipeline-assets/shadows/forward-screen/full-filter-expr.wgsl?raw';
import W_shadows_forward_screen_route_a_directional_and_contact from '../pipeline-assets/shadows/forward-screen/route-a-directional-and-contact.wgsl?raw';
import W_shadows_forward_screen_route_a_fullscreen_and_depth from '../pipeline-assets/shadows/forward-screen/route-a-fullscreen-and-depth.wgsl?raw';
import W_shadows_forward_screen_route_a_point_fragments from '../pipeline-assets/shadows/forward-screen/route-a-point-fragments.wgsl?raw';
import W_shadows_forward_screen_route_a_punctual_common from '../pipeline-assets/shadows/forward-screen/route-a-punctual-common.wgsl?raw';
import W_shadows_forward_screen_route_a_structs_and_inline_ssao from '../pipeline-assets/shadows/forward-screen/route-a-structs-and-inline-ssao.wgsl?raw';

export const FORWARD_SHADOW_PROJECTION_WGSL_ASSETS = {
  'shadows/forward-screen/forward-contact-shadow': W_shadows_forward_screen_forward_contact_shadow,
  'shadows/forward-screen/forward-shadow-projection':
    W_shadows_forward_screen_forward_shadow_projection,
  'shadows/forward-screen/full-filter-expr': W_shadows_forward_screen_full_filter_expr,
  'shadows/forward-screen/route-a-directional-and-contact':
    W_shadows_forward_screen_route_a_directional_and_contact,
  'shadows/forward-screen/route-a-fullscreen-and-depth':
    W_shadows_forward_screen_route_a_fullscreen_and_depth,
  'shadows/forward-screen/route-a-point-fragments':
    W_shadows_forward_screen_route_a_point_fragments,
  'shadows/forward-screen/route-a-punctual-common':
    W_shadows_forward_screen_route_a_punctual_common,
  'shadows/forward-screen/route-a-structs-and-inline-ssao':
    W_shadows_forward_screen_route_a_structs_and_inline_ssao,
} as const;
