import type { ThreeGpuAdapterInfo, ThreeHostBackendKind } from './contract';

/** Internal well-known symbol used by `@forgeax/engine/three/host` to query ForgeAX renderers. */
export const THREE_HOST_ADAPTER_INFO = Symbol.for('forgeax.three.host.getGpuAdapterInfo');

export interface RhiAdapterInfoSnapshot {
  readonly vendor: string;
  readonly architecture: string;
  readonly device: string;
  readonly description: string;
  readonly isFallbackAdapter: boolean;
}

export interface ThreeHostAdapterInfoProvider {
  readonly [THREE_HOST_ADAPTER_INFO]?: (() => Promise<ThreeGpuAdapterInfo>) | undefined;
}

const SOFTWARE_RENDERER_PATTERN =
  /SwiftShader|llvmpipe|Basic Render|Software Rasterizer|Apple Software/i;

export function mapRhiBackendKind(
  backendKind: 'webgpu' | 'wgpu-native' | 'wgpu-webgl2' | 'null' | undefined,
): ThreeHostBackendKind {
  if (backendKind === 'webgpu') return 'webgpu';
  if (backendKind === 'wgpu-native') return 'wgpu-native';
  if (backendKind === 'wgpu-webgl2') return 'webgl2';
  return 'unknown';
}

function synthesizeRendererLabel(info: RhiAdapterInfoSnapshot): string {
  const description = info.description.trim();
  if (description.length > 0) return description;
  const vendor = info.vendor.trim();
  const device = info.device.trim();
  if (device.length > 0) return vendor.length > 0 ? `${vendor} ${device}` : device;
  const architecture = info.architecture.trim();
  if (vendor.length > 0 && architecture.length > 0) return `${vendor} ${architecture}`;
  return vendor || architecture;
}

/** Format an RHI adapter identity snapshot into the public `ThreeGpuAdapterInfo` contract. */
export function formatRhiAdapterInfo(
  backendKind: 'webgpu' | 'wgpu-native' | 'wgpu-webgl2' | 'null' | undefined,
  info: RhiAdapterInfoSnapshot | undefined,
): ThreeGpuAdapterInfo {
  const backend = mapRhiBackendKind(backendKind);
  if (info === undefined) {
    return Object.freeze({
      backend,
      vendor: '',
      renderer: '',
      architecture: '',
      isFallback: false,
    });
  }
  const renderer = synthesizeRendererLabel(info);
  return Object.freeze({
    backend,
    vendor: info.vendor.trim(),
    renderer,
    architecture: info.architecture.trim(),
    isFallback: info.isFallbackAdapter || SOFTWARE_RENDERER_PATTERN.test(renderer),
  });
}
