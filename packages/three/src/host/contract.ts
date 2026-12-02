// Thin Three.js host/platform abstraction contract.
// Keeps backend-specific escape hatches (such as GPU adapter identity without a WebGL context)
// behind a minimal seam so games can stay engine-agnostic across Three.js and ForgeAX.

export type ThreeHostBackendKind = 'webgl2' | 'webgpu' | 'wgpu-native' | 'unknown';

export interface ThreeGpuAdapterInfo {
  readonly backend: ThreeHostBackendKind;
  readonly vendor: string;
  readonly renderer: string;
  readonly architecture: string;
  readonly isFallback: boolean;
}

export interface ThreeHostRendererLike {
  readonly getContext?: (() => unknown) | undefined;
  readonly init?: (() => Promise<unknown>) | undefined;
}
