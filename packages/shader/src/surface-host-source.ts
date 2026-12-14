import surfaceHostSource from './surface-host.wgsl?raw';

/**
 * Authoritative ForgeAX surface host WGSL (`SurfaceVertexInput`, `SurfaceOutput`,
 * `shade_surface_direct_ldr`, and `eval_surface()` extension hook).
 */
export const SURFACE_HOST_WGSL: string = surfaceHostSource;
