import type { RhiCanvasContext, RhiCanvasTarget, RhiDevice, RhiError } from '@forgeax/engine-rhi';
import type { MaterialShaderEntry } from '@forgeax/engine-shader';
import type { ImportTransport } from '@forgeax/engine-types';
import type { RenderFeatureHost } from '../features/host';
import type {
  HealthListenerRegistry,
  LostListenerRegistry,
  RhiErrorListenerRegistry,
} from '../lifecycle';
import type { OutputColorSpaceState } from '../output-color-space';
import type { GpuPassTimingError } from '../record/gpu-pass-timing/errors.js';
import type { GpuPassTimingCapture } from '../record/gpu-pass-timing/index.js';
import type {
  AtmosphereShaderSources,
  DepthPyramidShaderSources,
  FrameObservationDomain,
  RenderDebugOverlay,
  RendererOptions,
  RenderPassCpuIdentityCapture,
  RenderPipelineObservationCaptureOwner,
  SsrShaderSources,
} from '../render-contract';
import type { RhiBackendPack } from './backend-contract';
import type { RendererHostBundlerOptions } from './bundler-contract';
import type { RendererAssemblyImplementation } from './host-contract';
import type { MeshSsboGrowResult, MeshSsboState } from './mesh-ssbo-grow';

/** One resolved material source supplies the pipeline identity and layout. */
export interface MaterialPipelineSource {
  readonly entry: MaterialShaderEntry;
  readonly label: string;
  readonly moduleLabel: string;
  readonly layoutShaderId: string;
  readonly ownEntries: boolean;
}

export type WebGPUOutcome =
  | { kind: 'ok'; renderer: RendererAssemblyImplementation }
  | { kind: 'rhi-err'; error: RhiError }
  | { kind: 'throw'; error: Error };

export interface WebGPURendererInternals {
  canvas: RhiCanvasTarget;
  device: RhiDevice;
  context: RhiCanvasContext;
  options: RendererOptions | undefined;
  bundler: RendererHostBundlerOptions | undefined;
  lostRegistry: LostListenerRegistry;
  errorRegistry: RhiErrorListenerRegistry;
  healthRegistry: HealthListenerRegistry;
  pack: RhiBackendPack;
  importTransport?: ImportTransport | undefined;
  growMeshSsbo?: (neededMeshSlots: number, neededMaterialSlots: number) => MeshSsboGrowResult;
  meshSsboState?: MeshSsboState;
  featureHost?: RenderFeatureHost;
  debugOverlay?: RenderDebugOverlay;
  viewportOutput?: import('../viewport-output-contract').ViewportOutputExtension | undefined;
  ssrShaders?: SsrShaderSources | undefined;
  depthPyramidShaders?: DepthPyramidShaderSources | undefined;
  atmosphereShaders?: AtmosphereShaderSources | undefined;
  standardSceneShaders?:
    | import('../pipeline/standard-deferred-lighting').StandardSceneShaderSources
    | undefined;
  gpuPassTimingSubmittedWork?: Promise<void> | undefined;
  /** Null retires the loss observer when the Renderer is disposed. */
  lossObserver: { current: ((detail: string) => void) | null };
  /** Public output colour-space request and its current surface negotiation. */
  outputColorSpace: OutputColorSpaceState;
  generationState: {
    current: number;
    onStaleLoss?: () => void;
  };
  getMaterialShaderUvSetCount?: (materialShaderId: string) => number | undefined;
  gpuPassTimingDeviceGeneration?: number | undefined;
  gpuPassTimingCapture?: GpuPassTimingCapture | undefined;
  gpuPassTimingBeginReason?: GpuPassTimingError | undefined;
  observationCaptureOwner?: RenderPipelineObservationCaptureOwner;
  observationCaptureDomains?: readonly FrameObservationDomain[] | undefined;
  lodSelectionReadbackDemanded?: boolean | undefined;
  linearObservationDemanded?: boolean | undefined;
  observationFrameId?: number | undefined;
  observationGraphGeneration?: number | undefined;
  renderPassCpuIdentityCapture?: RenderPassCpuIdentityCapture | undefined;
}
