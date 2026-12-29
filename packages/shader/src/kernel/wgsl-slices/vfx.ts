import W_vfx_billboard from '../pipeline-assets/vfx/billboard.wgsl?raw';
import W_vfx_billboard_fragment from '../pipeline-assets/vfx/billboard-fragment.wgsl?raw';
import W_vfx_billboard_vb from '../pipeline-assets/vfx/billboard-vb.wgsl?raw';
import W_vfx_simulate from '../pipeline-assets/vfx/simulate.wgsl?raw';

export const VFX_WGSL_ASSETS = {
  'vfx/billboard': W_vfx_billboard,
  'vfx/billboard-fragment': W_vfx_billboard_fragment,
  'vfx/billboard-vb': W_vfx_billboard_vb,
  'vfx/simulate': W_vfx_simulate,
} as const;
