import W_ao_screen_fs_ssao_full_depth from '../pipeline-assets/ao/screen/fs-ssao-full-depth.wgsl?raw';
import W_ao_screen_fs_ssao_scaled_depth from '../pipeline-assets/ao/screen/fs-ssao-scaled-depth.wgsl?raw';
import W_ao_screen_fs_ssao_upsample from '../pipeline-assets/ao/screen/fs-ssao-upsample.wgsl?raw';
import W_core_passes_ssao_full_depth from '../pipeline-assets/core/passes/ssao-full-depth.wgsl?raw';

export const SSAO_WGSL_ASSETS = {
  'ao/screen/fs-ssao-full-depth': W_ao_screen_fs_ssao_full_depth,
  'ao/screen/fs-ssao-scaled-depth': W_ao_screen_fs_ssao_scaled_depth,
  'ao/screen/fs-ssao-upsample': W_ao_screen_fs_ssao_upsample,
  'core/passes/ssao-full-depth': W_core_passes_ssao_full_depth,
} as const;
