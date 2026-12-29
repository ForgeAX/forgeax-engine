import R_cloud_authoring_slot from './render-assets/cloud/authoring/slot.wgsl?raw';
import R_cloud_kernel_cloud_shadow_trace from './render-assets/cloud/kernel/cloud-shadow-trace.wgsl?raw';
import R_cloud_kernel_ibl_cube from './render-assets/cloud/kernel/ibl-cube.wgsl?raw';
import R_cloud_kernel_kernel_real_atmosphere from './render-assets/cloud/kernel/kernel-real-atmosphere.wgsl?raw';
import R_cloud_kernel_probe_atmo_bindings from './render-assets/cloud/kernel/probe-atmo-bindings.wgsl?raw';

/** Authoritative externalized cloud `.wgsl` assets formerly inlined inside `packages/render/src/cloud/`. */
export const RENDER_CLOUD_WGSL_ASSETS = {
  'cloud/authoring/slot': R_cloud_authoring_slot,
  'cloud/kernel/cloud-shadow-trace': R_cloud_kernel_cloud_shadow_trace,
  'cloud/kernel/ibl-cube': R_cloud_kernel_ibl_cube,
  'cloud/kernel/kernel-real-atmosphere': R_cloud_kernel_kernel_real_atmosphere,
  'cloud/kernel/probe-atmo-bindings': R_cloud_kernel_probe_atmo_bindings,
} as const;
