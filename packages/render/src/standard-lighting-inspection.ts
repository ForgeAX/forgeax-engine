export interface ClusterOccupancyReport {
  readonly conservative: { readonly max: number; readonly mean: number };
  readonly exact: { readonly max: number; readonly mean: number };
}

export interface StandardAmbientOcclusionInspection {
  readonly requested: boolean;
  readonly status: 'off' | 'active' | 'requested-unavailable';
  readonly algorithm: 'ssao' | 'gtao';
  readonly requestedMethod: StandardAmbientOcclusionInspection['algorithm'];
  readonly effectiveMethod: StandardAmbientOcclusionInspection['algorithm'];
  readonly methodFallback?: 'forward-only-ssao';
  readonly levels: number;
  readonly historyFrames?: number | undefined;
  readonly execution: 'none' | 'fragment' | 'compute';
  readonly reason?:
    | 'disabled'
    | 'requested-passes-not-in-active-graph'
    | 'forward-direct-output'
    | 'forward-prepass-disabled';
  readonly producerId: 'forgeax::standard::surface-data';
  readonly input: {
    readonly normalSchema:
      | 'forgeax::scene-data::standard-gbuffer-normal-v2'
      | 'forgeax::scene-data::standard-surface-normal-v1'
      | 'standard-gbuffer/4'
      | 'depth-reconstruction';
    readonly normalSpace: 'world' | 'view';
    readonly normalEncoding:
      | 'xyz10-valid30-dfg31-roughness8-occlusion8'
      | 'octahedral-normal-x12-y12-roughness-u8'
      | 'xyz10'
      | 'depth-reconstructed';
    readonly normalFormat: 'rg32uint' | 'r32uint' | 'none';
    readonly depthSchema: 'forgeax::scene-data::standard-surface-depth-v1';
    readonly depthSpace: 'camera-device-depth';
    readonly depthEncoding: 'rhi-zero-to-one';
    readonly depthFormat: 'depth32float-stencil8';
    readonly coverage: 'opaque-alpha-mask';
    readonly extent?: { readonly width: number; readonly height: number };
    readonly bytes?: number;
    readonly additionalBytes?: number;
  };
  readonly numerical: {
    readonly radius: number;
    readonly bias: number;
    readonly intensity: number;
    readonly thickness: number;
    readonly distanceExponent: number;
    readonly distanceFallOff: number;
    readonly resolutionScale: number;
    readonly quality: number | 'low' | 'medium' | 'high';
    readonly sampleBudget: number;
    readonly rawIntensityApplication: 'ssao-output' | 'gtao-spatial' | 'none';
    readonly filter: 'quad-normal' | 'gtao-depth-plane' | 'none';
  };
  readonly output: {
    readonly rawFormat: 'rgba8unorm' | 'r8unorm';
    readonly filteredFormat: 'r8unorm' | 'rgba8unorm';
    readonly channel?: 'a';
    readonly extent?: { readonly width: number; readonly height: number };
    readonly rawBytes?: number;
    readonly filteredBytes?: number;
    readonly horizontalBytes?: number;
    readonly clusterRegionBytes: number;
  };
  readonly work: {
    readonly rawPixels: number;
    readonly filterTapBudget: number;
    readonly depthCandidateBudget: number;
  };
  readonly passes: readonly string[];
  readonly graphGeneration?: number;
  readonly deviceGeneration: number;
  readonly failure?: {
    readonly stage: 'active-graph';
    readonly code: 'requested-passes-not-in-active-graph';
    readonly recovery: 'retry-or-rebuild-standard-pipeline';
  };
}

export interface StandardClusterGridShape {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface StandardClusterTransportInspection {
  readonly renderPath: 'forward' | 'deferred';
  readonly transport: 'compute-storage' | 'cpu-storage' | 'cpu-texture';
  readonly producer: 'gpu' | 'gpu-compute' | 'cpu';
  readonly requested: number;
  readonly admitted: number;
  readonly droppedLocalLights: number;
  readonly clusterEntryCapK: number | null;
  readonly droppedClusterEntries: number;
  readonly shadowed: number;
  readonly maxLights: number;
  readonly indexCount: number;
  readonly occupied: number;
  readonly clusterGridBytes: number;
  readonly lightIndexListBytes: number;
  readonly lightDataBytes: number;
  readonly lightBoundsBytes: number;
  readonly grid: StandardClusterGridShape;
  readonly lightsPerCluster?: ClusterOccupancyReport;
  readonly ambientOcclusion: StandardAmbientOcclusionInspection;
}

export interface StandardNoLocalLightingInspection {
  readonly renderPath: 'forward' | 'deferred';
  readonly transport: 'not-required';
  readonly producer: 'none';
  readonly requested: 0;
  readonly admitted: 0;
  readonly droppedLocalLights: 0;
  readonly clusterEntryCapK: null;
  readonly droppedClusterEntries: 0;
  readonly shadowed: 0;
  readonly maxLights: number;
  readonly indexCount: 0;
  readonly occupied: 0;
  readonly clusterGridBytes: 0;
  readonly lightIndexListBytes: 0;
  readonly lightDataBytes: 0;
  readonly lightBoundsBytes: 0;
  readonly grid: StandardClusterGridShape;
  readonly ambientOcclusion: StandardAmbientOcclusionInspection;
}

export type StandardLightingInspection =
  | StandardClusterTransportInspection
  | StandardNoLocalLightingInspection;
