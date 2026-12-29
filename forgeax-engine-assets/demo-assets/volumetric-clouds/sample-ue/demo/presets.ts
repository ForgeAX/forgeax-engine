/**
 * Cloud quality settings from `FCloudPresetSpec` in
 * `CloudDemo/Source/CloudDemo/CloudDemoPlayerController.h:L16-L35` and
 * `CloudDemoPlayerController.cpp:L48-L189`.
 */
export interface CloudPresetSpec {
  readonly index: number;
  readonly code: 'X0' | 'X1' | 'X2' | 'X3' | 'X4' | 'X5';
  readonly title: string;
  readonly cloudEnabled: boolean;
  readonly useOptimizedMaterial: boolean;
  readonly screenPercentage: number;
  readonly scalabilityLevel: 0 | 1 | 2;
  readonly viewSampleScale: number;
  readonly shadowSampleScale: number;
  readonly reflSampleScale: number;
  readonly shadowReflSampleScale: number;
  readonly tracingMaxDistanceKm: number;
  readonly stopTransmittance: number;
  readonly skyLightCloudDiv: 2 | 4;
  readonly reflRayMaxCount: number;
  readonly shadowReflRayMaxCount: number;
}

export const CLOUD_PRESETS: readonly CloudPresetSpec[] = Object.freeze([
  // X0: Baseline 1080p Low (Uncompressed 3D Volume Texture BGRA8, Scale 1.0/1.0)
  Object.freeze({
    index: 0,
    code: 'X0',
    title: 'X0  基线 1080p (Low)',
    cloudEnabled: true,
    useOptimizedMaterial: false,
    screenPercentage: 100,
    scalabilityLevel: 0,
    viewSampleScale: 1.0,
    shadowSampleScale: 1.0,
    reflSampleScale: 1.0,
    shadowReflSampleScale: 1.0,
    tracingMaxDistanceKm: 50.0,
    stopTransmittance: 0.005,
    skyLightCloudDiv: 2,
    reflRayMaxCount: 80,
    shadowReflRayMaxCount: 24,
  }),
  // X1: Native 1080p Optimized (TC_Masks volume, 0.65/0.55)
  Object.freeze({
    index: 1,
    code: 'X1',
    title: 'X1  原生 1080p 优化 (Low)',
    cloudEnabled: true,
    useOptimizedMaterial: true,
    screenPercentage: 100,
    scalabilityLevel: 0,
    viewSampleScale: 0.65,
    shadowSampleScale: 0.55,
    reflSampleScale: 0.5,
    shadowReflSampleScale: 0.5,
    tracingMaxDistanceKm: 45.0,
    stopTransmittance: 0.01,
    skyLightCloudDiv: 4,
    reflRayMaxCount: 16,
    shadowReflRayMaxCount: 6,
  }),
  // X2: Recommended Primary - TSR 67% Low (TC_Masks volume)
  Object.freeze({
    index: 2,
    code: 'X2',
    title: 'X2  TSR 67% 推荐主档 ★ (Low)',
    cloudEnabled: true,
    useOptimizedMaterial: true,
    screenPercentage: 67,
    scalabilityLevel: 0,
    viewSampleScale: 1.05,
    shadowSampleScale: 0.4,
    reflSampleScale: 0.5,
    shadowReflSampleScale: 0.5,
    tracingMaxDistanceKm: 50.0,
    stopTransmittance: 0.005,
    skyLightCloudDiv: 4,
    reflRayMaxCount: 16,
    shadowReflRayMaxCount: 6,
  }),
  // X3: 67% Medium, irradiance field gather and screen-space reflections.
  Object.freeze({
    index: 3,
    code: 'X3',
    title: 'X3  TSR 67% 中画质',
    cloudEnabled: true,
    useOptimizedMaterial: true,
    screenPercentage: 67,
    scalabilityLevel: 1,
    viewSampleScale: 0.8,
    shadowSampleScale: 0.75,
    reflSampleScale: 0.5,
    shadowReflSampleScale: 0.5,
    tracingMaxDistanceKm: 50.0,
    stopTransmittance: 0.005,
    skyLightCloudDiv: 4,
    reflRayMaxCount: 16,
    shadowReflRayMaxCount: 6,
  }),
  // X4: 67% High, screen probe gather and Lumen reflections where supported.
  Object.freeze({
    index: 4,
    code: 'X4',
    title: 'X4  TSR 67% 高画质',
    cloudEnabled: true,
    useOptimizedMaterial: true,
    screenPercentage: 67,
    scalabilityLevel: 2,
    viewSampleScale: 0.8,
    shadowSampleScale: 0.75,
    reflSampleScale: 0.5,
    shadowReflSampleScale: 0.5,
    tracingMaxDistanceKm: 50.0,
    stopTransmittance: 0.005,
    skyLightCloudDiv: 4,
    reflRayMaxCount: 16,
    shadowReflRayMaxCount: 6,
  }),
  // X5: Cloud Off Reference (TSR 67% Low)
  Object.freeze({
    index: 5,
    code: 'X5',
    title: 'X5  关云性能参考档 (Low)',
    cloudEnabled: false,
    useOptimizedMaterial: true,
    screenPercentage: 67,
    scalabilityLevel: 0,
    viewSampleScale: 0.8,
    shadowSampleScale: 0.75,
    reflSampleScale: 0.5,
    shadowReflSampleScale: 0.5,
    tracingMaxDistanceKm: 50.0,
    stopTransmittance: 0.005,
    skyLightCloudDiv: 4,
    reflRayMaxCount: 16,
    shadowReflRayMaxCount: 6,
  }),
]);

export interface CloudCvarOverrides {
  readonly vrtMode?: 0 | 1 | 2 | 3;
  readonly vrtUpsamplingMode?: 0 | 1 | 2 | 3 | 4;
  readonly vrtReprojectionBoxConstraint?: boolean;
  readonly vrtMinDistanceKmToDisableDisocclusion?: number;
  readonly viewSampleScale?: number;
  readonly shadowSampleScale?: number;
  readonly stopTransmittance?: number;
  readonly screenPercentage?: number;
}

/**
 * Computes effective (viewSampleScale, shadowSampleScale) matching
 * `ACloudDemoPlayerController::GetCloudSampleScales` (`CloudDemoPlayerController.cpp:L498-L505`).
 */
export function getEffectiveCloudSampleScales(
  spec: CloudPresetSpec,
  stratocumulusSampleWeight: number,
  overrides: CloudCvarOverrides = {},
): readonly [number, number] {
  const w = spec.index === 2 ? Math.min(1, Math.max(0, stratocumulusSampleWeight)) : 0;
  const viewScale =
    overrides.viewSampleScale !== undefined && overrides.viewSampleScale > 0
      ? overrides.viewSampleScale
      : spec.viewSampleScale + (0.8 - spec.viewSampleScale) * w;
  const shadowScale =
    overrides.shadowSampleScale !== undefined && overrides.shadowSampleScale > 0
      ? overrides.shadowSampleScale
      : spec.shadowSampleScale + (0.3 - spec.shadowSampleScale) * w;
  return [viewScale, shadowScale] as const;
}

/** Renderer CVars from ACloudDemoPlayerController::ApplyPreset. Engine distances are metres. */
export function cloudRenderPolicy(spec: CloudPresetSpec, overrides: CloudCvarOverrides = {}) {
  return {
    viewRaySampleMaxCount: 768,
    shadowViewRaySampleMaxCount: 80,
    distanceToMaxSamplesMeters: 15_000,
    sampleMinCount: 2,
    stepSizeOnZeroConservativeDensity: 1,
    emptySpaceSkipping: false,
    volumetricRenderTarget: true,
    mode: overrides.vrtMode ?? 0,
    scale: 1,
    upsamplingMode: overrides.vrtUpsamplingMode ?? 4,
    reprojectionBoxConstraint: overrides.vrtReprojectionBoxConstraint ?? false,
    minimumDistanceToDisableDisocclusionMeters:
      (overrides.vrtMinDistanceKmToDisableDisocclusion ?? 5) * 1000,
    reflectionRaySampleMaxCount: spec.reflRayMaxCount,
    shadowReflectionRaySampleMaxCount: spec.shadowReflRayMaxCount,
  };
}

// UE 5.10 BaseScalability.ini. Values confirmed by the six live SimBlank view snapshots.
export function atmosphereQuality(level: CloudPresetSpec['scalabilityLevel']) {
  return {
    skyViewSampleCountMin: level === 0 ? 2 : 4,
    skyViewSampleCountMax: [16, 32, 64][level],
    transmittanceSmallFormat: level === 0,
    aerialPerspectiveDepth: level === 0 ? 8 : 16,
  };
}
