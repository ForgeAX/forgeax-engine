// ForgeAX implementation of the thin Three Host abstraction.
// Reads GPU adapter identity from the renderer's active RHI / WebGPU adapter without needing
// a WebGL context, and gracefully falls back to the Three.js WebGL2 path if given a vanilla renderer.

import type { ThreeGpuAdapterInfo, ThreeHostRendererLike } from './contract';
import { THREE_HOST_ADAPTER_INFO, type ThreeHostAdapterInfoProvider } from './internal';
import { getGpuAdapterInfo as getWebGlGpuAdapterInfo } from './three';

export type { ThreeGpuAdapterInfo, ThreeHostBackendKind, ThreeHostRendererLike } from './contract';

/**
 * Query GPU adapter identity from a ForgeAX Three-compatible renderer (via RHI / WebGPU
 * `adapter.info`) or fall back to standard Three.js WebGL2 debug renderer info when called
 * with a vanilla `THREE.WebGLRenderer`. Never throws.
 */
export async function getGpuAdapterInfo(
  renderer?: ThreeHostRendererLike | null,
): Promise<ThreeGpuAdapterInfo> {
  if (renderer !== null && renderer !== undefined && typeof renderer === 'object') {
    const provider = renderer as ThreeHostAdapterInfoProvider;
    const readAdapterInfo = provider[THREE_HOST_ADAPTER_INFO];
    if (typeof readAdapterInfo === 'function') {
      try {
        return await readAdapterInfo.call(renderer);
      } catch {
        return Object.freeze({
          backend: 'unknown',
          vendor: '',
          renderer: '',
          architecture: '',
          isFallback: false,
        });
      }
    }
  }
  return getWebGlGpuAdapterInfo(renderer);
}
