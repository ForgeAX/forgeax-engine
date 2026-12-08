// Default pure Three.js implementation of the thin Three Host abstraction.
// Intentionally carries zero ForgeAX or Three.js runtime imports so pure Three.js apps can
// use or mirror this module directly and switch to `@forgeax/engine/three/host` via bundler alias.

import type { ThreeGpuAdapterInfo, ThreeHostRendererLike } from './contract';

interface WebGlDebugRendererInfoLike {
  readonly UNMASKED_VENDOR_WEBGL: number;
  readonly UNMASKED_RENDERER_WEBGL: number;
}

interface WebGlContextLike {
  readonly VENDOR?: number | undefined;
  readonly RENDERER?: number | undefined;
  getExtension?(name: string): unknown;
  getParameter?(pname: number): unknown;
}

const SOFTWARE_RENDERER_PATTERN =
  /SwiftShader|llvmpipe|Basic Render|Software Rasterizer|Apple Software/i;

const UNKNOWN_GPU_ADAPTER_INFO: ThreeGpuAdapterInfo = Object.freeze({
  backend: 'unknown',
  vendor: '',
  renderer: '',
  architecture: '',
  isFallback: false,
});

function readGlString(gl: WebGlContextLike, pname: number | undefined): string {
  if (pname === undefined || typeof gl.getParameter !== 'function') return '';
  const value = gl.getParameter(pname);
  return typeof value === 'string' ? value.trim() : '';
}

function readWebGlContext(
  renderer: ThreeHostRendererLike | null | undefined,
): WebGlContextLike | null {
  if (renderer === null || renderer === undefined || typeof renderer.getContext !== 'function') {
    return null;
  }
  try {
    const context = renderer.getContext();
    if (context === null || context === undefined || typeof context !== 'object') return null;
    return context as WebGlContextLike;
  } catch {
    return null;
  }
}

/**
 * Query GPU adapter identity from a standard Three.js `WebGLRenderer` without exposing
 * WebGL context details to caller gameplay code. Never throws on missing or restricted contexts.
 */
export async function getGpuAdapterInfo(
  renderer?: ThreeHostRendererLike | null,
): Promise<ThreeGpuAdapterInfo> {
  const gl = readWebGlContext(renderer);
  if (gl === null) return UNKNOWN_GPU_ADAPTER_INFO;
  try {
    const debugExt =
      typeof gl.getExtension === 'function'
        ? (gl.getExtension('WEBGL_debug_renderer_info') as WebGlDebugRendererInfoLike | null)
        : null;
    const vendor = readGlString(gl, debugExt?.UNMASKED_VENDOR_WEBGL) || readGlString(gl, gl.VENDOR);
    const gpuRenderer =
      readGlString(gl, debugExt?.UNMASKED_RENDERER_WEBGL) || readGlString(gl, gl.RENDERER);
    return Object.freeze({
      backend: 'webgl2',
      vendor,
      renderer: gpuRenderer,
      architecture: '',
      isFallback: SOFTWARE_RENDERER_PATTERN.test(gpuRenderer),
    });
  } catch {
    return UNKNOWN_GPU_ADAPTER_INFO;
  }
}
